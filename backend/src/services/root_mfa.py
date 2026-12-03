"""
AWS Root virtual MFA status / setup / reset service.

Root MFA activation cannot use the public `iam` (2010-05-08) `EnableMFADevice`
action directly because AWS enforces a non-null IAM `UserName` there. Instead,
AWS exposes `EnableRootMFADevice` and `DeactivateRootMFADevice` on
`https://iam.amazonaws.com/` under the `iamadmin` SigV4 service (without
`Version` or `UserName`), which CloudTrail records as `EnableMFADevice` with
`userName: "AWS Root User"`.

Security: AK/SK, MFA codes, and `Base32StringSeed` exist only in memory for
the single request and are never cached, logged, or persisted to disk.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import struct
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from typing import Any

import boto3
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.config import Config
from botocore.credentials import Credentials as BotocoreCredentials
from botocore.exceptions import ClientError

from src.aws.clients import Creds
from src.shared.errors import BadRequest, InvalidCredentials, UpstreamError

_IAM_REGION = "us-east-1"
_IAM_ENDPOINT = "https://iam.amazonaws.com/"

_CRED_ERROR_CODES = frozenset(
    {
        "InvalidClientTokenId",
        "SignatureDoesNotMatch",
        "AuthFailure",
        "UnrecognizedClientException",
        "ExpiredToken",
        "TokenRefreshRequired",
    }
)

_ROOT_IAM_CONFIG = Config(
    parameter_validation=False,
    retries={"max_attempts": 2, "mode": "standard"},
    connect_timeout=3,
    read_timeout=15,
    user_agent_extra="aws-panel/0.1",
)

_STS_CONFIG = Config(
    retries={"max_attempts": 2, "mode": "standard"},
    connect_timeout=3,
    read_timeout=15,
    user_agent_extra="aws-panel/0.1",
)


def _fresh_iam(creds: Creds) -> Any:
    """Create a non-cached IAM client with parameter_validation=False."""
    return boto3.client(
        "iam",
        region_name=_IAM_REGION,
        aws_access_key_id=creds.access_key,
        aws_secret_access_key=creds.secret_key,
        aws_session_token=creds.session_token,
        config=_ROOT_IAM_CONFIG,
    )


def _fresh_sts(creds: Creds) -> Any:
    return boto3.client(
        "sts",
        region_name=_IAM_REGION,
        aws_access_key_id=creds.access_key,
        aws_secret_access_key=creds.secret_key,
        aws_session_token=creds.session_token,
        config=_STS_CONFIG,
    )


def _classify_code(code: str, msg: str, action: str) -> Exception:
    if code in _CRED_ERROR_CODES:
        return InvalidCredentials(f"Root AK/SK 无效或已过期 ({code})")
    if code in {"AccessDenied", "AccessDeniedException"}:
        if "without a MFA" in msg or "with long term credentials" in msg or "authenticated with an MFA" in msg:
            return BadRequest(
                "该 Root 账号已绑定 MFA，AWS 安全策略要求先提供当前 6 位 MFA 验证码完成身份验证后才能解绑或更换 MFA"
            )
        return BadRequest(f"无权操作 Root MFA ({msg})")
    if code in {"LimitExceeded", "LimitExceededException"}:
        return BadRequest("该账号虚拟 MFA 设备数量已达上限（AWS 单账号最多 8 个），请先清理旧设备")
    if code == "InvalidAuthenticationCode":
        return UpstreamError("TOTP 动态码校验失败（可能受宿主机时钟偏移影响），请重试")
    return UpstreamError(f"{action} failed: {code} - {msg}")


def _classify_error(e: ClientError, action: str) -> Exception:
    code = e.response.get("Error", {}).get("Code", "Unknown")
    msg = e.response.get("Error", {}).get("Message", str(e))
    return _classify_code(code, msg, action)


def _parse_xml_error(xml_text: str) -> tuple[str, str]:
    try:
        root = ET.fromstring(xml_text)
        code_el = root.find(".//{*}Code")
        msg_el = root.find(".//{*}Message")
        code = code_el.text.strip() if code_el is not None and code_el.text else "Unknown"
        msg = msg_el.text.strip() if msg_el is not None and msg_el.text else xml_text
        return code, msg
    except Exception:  # noqa: BLE001
        return "Unknown", xml_text


class _IamAdminError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


def _call_iamadmin(creds: Creds, params: dict[str, str]) -> str:
    """Invoke `iamadmin` Query action on https://iam.amazonaws.com/ (no Version)."""
    body = urllib.parse.urlencode(params)
    req = AWSRequest(
        method="POST",
        url=_IAM_ENDPOINT,
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded; charset=utf-8"},
    )
    boto_creds = BotocoreCredentials(
        creds.access_key,
        creds.secret_key,
        creds.session_token,
    )
    SigV4Auth(boto_creds, "iamadmin", _IAM_REGION).add_auth(req)
    data = req.body if isinstance(req.body, bytes) else req.body.encode("utf-8")
    ureq = urllib.request.Request(
        req.url,
        data=data,
        headers=dict(req.headers),
        method="POST",
    )
    try:
        with urllib.request.urlopen(ureq, timeout=15) as resp:
            return resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        code, msg = _parse_xml_error(err_body)
        raise _IamAdminError(code, msg) from e


def _verify_root_identity(creds: Creds) -> tuple[str, str]:
    """Confirm credentials are valid and belong to the account Root user."""
    sts = _fresh_sts(creds)
    try:
        ident = sts.get_caller_identity()
    except ClientError as e:
        raise _classify_error(e, "sts.get_caller_identity") from e

    arn: str = ident["Arn"]
    account_id: str = ident["Account"]
    if not arn.endswith(":root"):
        raise BadRequest(
            "必须使用 Root 账号的 AK/SK（当前凭证不是 Root 身份，普通 IAM 用户无权管理 Root MFA）"
        )
    return account_id, arn


def _totp_at(secret_b32: str, timestamp: int, step: int = 30, digits: int = 6) -> str:
    """Compute RFC 6238 TOTP code (HMAC-SHA1, 30s step, 6 digits)."""
    normalized = secret_b32.strip().upper().replace(" ", "")
    normalized += "=" * (-len(normalized) % 8)
    key = base64.b32decode(normalized, casefold=True)
    counter = int(timestamp) // step
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(code % (10**digits)).zfill(digits)


def get_root_mfa_status(creds: Creds) -> dict[str, Any]:
    """Check whether the Root account currently has bound MFA devices."""
    account_id, arn = _verify_root_identity(creds)
    iam = _fresh_iam(creds)
    try:
        devices = iam.list_mfa_devices().get("MFADevices", [])
    except ClientError as e:
        raise _classify_error(e, "iam.list_mfa_devices") from e

    return {
        "account_id": account_id,
        "arn": arn,
        "has_mfa": len(devices) > 0,
        "devices": [
            {
                "serial_number": d["SerialNumber"],
                "enable_date": (
                    d["EnableDate"].isoformat() if d.get("EnableDate") else None
                ),
                "is_virtual": ":mfa/" in d["SerialNumber"],
            }
            for d in devices
        ],
    }


def _deactivate_root_device(
    creds: Creds,
    mfa_creds: Creds | None,
    serial: str,
) -> None:
    """Deactivate a Root MFA device via iamadmin (with iam fallback)."""
    auth_creds = mfa_creds or creds
    try:
        _call_iamadmin(
            auth_creds,
            {"Action": "DeactivateRootMFADevice", "SerialNumber": serial},
        )
        return
    except _IamAdminError as e:
        if e.code in _CRED_ERROR_CODES and mfa_creds is not None:
            # Try public iam DeactivateMFADevice with the MFA-authenticated session
            try:
                _fresh_iam(mfa_creds).deactivate_mfa_device(SerialNumber=serial)
                return
            except ClientError as ce:
                raise _classify_error(ce, "iam.deactivate_mfa_device") from ce
        raise _classify_code(e.code, e.message, "iamadmin.DeactivateRootMFADevice") from e


def setup_or_reset_root_mfa(
    creds: Creds,
    reset: bool = True,
    mfa_code: str | None = None,
) -> dict[str, Any]:
    """Bind a new virtual MFA device to Root, resetting existing ones if present."""
    account_id, _ = _verify_root_identity(creds)
    iam = _fresh_iam(creds)

    # Step 1: list existing MFA devices bound to Root (omit UserName)
    try:
        existing_devices = iam.list_mfa_devices().get("MFADevices", [])
    except ClientError as e:
        raise _classify_error(e, "iam.list_mfa_devices") from e

    if existing_devices and not reset:
        raise BadRequest("当前 Root 账号已绑定 MFA 设备，请确认重置后继续")

    # Step 2: deactivate & delete existing devices when resetting
    replaced_serials: list[str] = []
    skipped_non_virtual: list[str] = []
    if existing_devices:
        code_clean = (mfa_code or "").strip().replace(" ", "")
        mfa_creds: Creds | None = None
        if code_clean:
            auth_serial = existing_devices[0]["SerialNumber"]
            sts = _fresh_sts(creds)
            try:
                tok = sts.get_session_token(
                    DurationSeconds=900,
                    SerialNumber=auth_serial,
                    TokenCode=code_clean,
                )["Credentials"]
                mfa_creds = Creds(
                    access_key=tok["AccessKeyId"],
                    secret_key=tok["SecretAccessKey"],
                    session_token=tok["SessionToken"],
                )
            except ClientError as e:
                err_code = e.response.get("Error", {}).get("Code", "Unknown")
                if err_code == "AccessDenied":
                    raise BadRequest("当前 6 位 MFA 验证码不正确，请重新输入") from e
                raise _classify_error(e, "sts.get_session_token") from e
        elif creds.session_token:
            mfa_creds = creds
        else:
            raise BadRequest(
                "该 Root 账号已绑定 MFA，AWS 不允许仅凭长期 Root AK/SK 直接解绑；请填写当前 6 位 MFA 验证码后再点重置，或先在控制台解绑旧 MFA。"
            )

        for dev in existing_devices:
            old_serial = dev["SerialNumber"]
            _deactivate_root_device(creds, mfa_creds, old_serial)
            replaced_serials.append(old_serial)
            if ":mfa/" in old_serial:
                try:
                    iam.delete_virtual_mfa_device(SerialNumber=old_serial)
                except ClientError:
                    # Best effort cleanup — do not abort if AWS already removed it
                    pass
            else:
                skipped_non_virtual.append(old_serial)

    # Step 3: create new virtual MFA device with random UUID name
    device_name = str(uuid.uuid4())
    try:
        created = iam.create_virtual_mfa_device(VirtualMFADeviceName=device_name)
    except ClientError as e:
        raise _classify_error(e, "iam.create_virtual_mfa_device") from e

    vdev = created["VirtualMFADevice"]
    serial_number: str = vdev["SerialNumber"]
    raw_seed = vdev["Base32StringSeed"]
    # botocore already base64-decoded the wire payload into ASCII Base32 bytes.
    seed = (
        raw_seed.decode("utf-8")
        if isinstance(raw_seed, (bytes, bytearray))
        else str(raw_seed)
    ).strip()

    # Step 4 & 5: compute two consecutive TOTP codes and enable via iamadmin:EnableRootMFADevice
    def _enable_once() -> None:
        now = int(time.time())
        code1 = _totp_at(seed, now - 30)
        code2 = _totp_at(seed, now)
        _call_iamadmin(
            creds,
            {
                "Action": "EnableRootMFADevice",
                "SerialNumber": serial_number,
                "AuthenticationCode1": code1,
                "AuthenticationCode2": code2,
            },
        )

    try:
        try:
            _enable_once()
        except _IamAdminError as e:
            if e.code == "InvalidAuthenticationCode":
                time.sleep(2)
                _enable_once()
            else:
                raise
    except _IamAdminError as e:
        # Clean up orphan virtual MFA device so we do not exhaust the 8-device quota.
        try:
            iam.delete_virtual_mfa_device(SerialNumber=serial_number)
        except Exception:  # noqa: BLE001
            pass
        raise _classify_code(e.code, e.message, "iamadmin.EnableRootMFADevice") from e

    # Step 6: build standard otpauth URI
    parts = serial_number.split(":")
    acct_for_uri = parts[4] if len(parts) > 4 and parts[4] else account_id
    otpauth_uri = f"otpauth://totp/AWS:root-{acct_for_uri}?secret={seed}&issuer=AWS"

    return {
        "account_id": acct_for_uri,
        "serial_number": serial_number,
        "secret_seed": seed,
        "otpauth_uri": otpauth_uri,
        "had_existing_mfa": len(existing_devices) > 0,
        "replaced_serials": replaced_serials,
        "skipped_non_virtual": skipped_non_virtual,
    }
