"""
Bedrock permissions panel — data for the BedrockModal.

Fetches `us-east-1` Bedrock model quotas (TPM, RPM, Daily where applicable)
for the configured model list by querying AWS Service Quotas dynamically via
`list_aws_default_service_quotas` (cached per container, account-independent)
and `list_service_quotas` (per-account applied values).

Returning both `applied` and `default` side-by-side (`applied / default`)
makes it obvious when an account is throttled below AWS defaults (e.g. 0).
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

from botocore.exceptions import ClientError

from src.aws.clients import Creds, get_client
from src.shared.errors import BadRequest, UpstreamError

log = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Known QuotaCodes (exact fast-path for models whose codes are already known)
# ---------------------------------------------------------------------------

QUOTA_SAGEMAKER_NOTEBOOK = ("sagemaker", "L-04CE2E67")

KNOWN_QUOTA_CODES: dict[str, dict[str, str]] = {
    "4.8": {"tpm": "L-DB99DCDB", "daily": "L-AFE3B2BE"},
    "4.7": {"tpm": "L-5DB28B7B", "daily": "L-0A609FDF"},
    "4.6": {"tpm": "L-0AD9BBE8", "daily": "L-82CD9B28", "rpm": "L-11DFF789"},
}


# ---------------------------------------------------------------------------
# Model catalog (order matches the UI)
# ---------------------------------------------------------------------------

BEDROCK_MODEL_SPECS: list[dict[str, Any]] = [
    {
        "key": "gpt-6.1-sol",
        "name": "GPT-6.1 Sol",
        "inference_profile_id": "global.openai.gpt-6.1-sol",
        "foundation_model_id": "openai.gpt-6.1-sol",
        "patterns": [r"gpt[- ]?6\.1[- ]?sol"],
        "exclude": [],
        "metrics": ("tpm",),
    },
    {
        "key": "gpt-6-astra",
        "name": "GPT-6 Astra",
        "inference_profile_id": "global.openai.gpt-6-astra",
        "foundation_model_id": "openai.gpt-6-astra",
        "patterns": [r"gpt[- ]?6[- ]?astra"],
        "exclude": [],
        "metrics": ("tpm",),
    },
    {
        "key": "gpt-6-sol",
        "name": "GPT-6 Sol",
        "inference_profile_id": "global.openai.gpt-6-sol",
        "foundation_model_id": "openai.gpt-6-sol",
        "patterns": [r"gpt[- ]?6[- ]?sol"],
        "exclude": [r"6\.1"],
        "metrics": ("tpm",),
    },
    {
        "key": "gpt-6-luna",
        "name": "GPT-6 Luna",
        "inference_profile_id": "global.openai.gpt-6-luna",
        "foundation_model_id": "openai.gpt-6-luna",
        "patterns": [r"gpt[- ]?6[- ]?luna"],
        "exclude": [],
        "metrics": ("tpm",),
    },
    {
        "key": "claude-fable-5",
        "name": "Claude Fable 5",
        "inference_profile_id": "global.anthropic.claude-fable-5",
        "foundation_model_id": "anthropic.claude-fable-5-v1:0",
        "patterns": [r"claude[- ]?fable[- ]?5"],
        "exclude": [],
        "metrics": ("tpm",),
    },
    {
        "key": "claude-opus-5",
        "name": "Claude Opus 5",
        "inference_profile_id": "global.anthropic.claude-opus-5",
        "foundation_model_id": "anthropic.claude-opus-5-v1:0",
        "patterns": [r"claude[- ]?opus[- ]?5"],
        "exclude": [r"4\.5", r"5\.\d"],
        "metrics": ("tpm",),
    },
    {
        "key": "4.8",
        "name": "Claude Opus 4.8",
        "inference_profile_id": "global.anthropic.claude-opus-4-8",
        "foundation_model_id": "anthropic.claude-opus-4-8-v1:0",
        "patterns": [r"claude[- ]?opus[- ]?4\.8", r"claude-opus-4-8"],
        "exclude": [],
        "metrics": ("tpm", "daily"),
    },
    {
        "key": "4.7",
        "name": "Claude Opus 4.7",
        "inference_profile_id": "global.anthropic.claude-opus-4-7",
        "foundation_model_id": "anthropic.claude-opus-4-7-v1:0",
        "patterns": [r"claude[- ]?opus[- ]?4\.7", r"claude-opus-4-7"],
        "exclude": [],
        "metrics": ("tpm", "daily"),
    },
    {
        "key": "4.6",
        "name": "Claude Opus 4.6",
        "inference_profile_id": "global.anthropic.claude-opus-4-6-v1",
        "foundation_model_id": "anthropic.claude-opus-4-6-v1:0",
        "patterns": [r"claude[- ]?opus[- ]?4\.6", r"claude-opus-4-6"],
        "exclude": [],
        "metrics": ("tpm", "rpm", "daily"),
    },
    {
        "key": "claude-sonnet-5",
        "name": "Claude Sonnet 5",
        "inference_profile_id": "global.anthropic.claude-sonnet-5",
        "foundation_model_id": "anthropic.claude-sonnet-5-v1:0",
        "patterns": [r"claude[- ]?sonnet[- ]?5"],
        "exclude": [r"4\.5", r"3\.5", r"5\.\d"],
        "metrics": ("tpm",),
    },
]


# ---------------------------------------------------------------------------
# Service Quotas listing & matching
# ---------------------------------------------------------------------------

# Default quotas are identical across all accounts in a region.
_DEFAULT_BEDROCK_CACHE: dict[str, list[dict[str, Any]]] = {}


def _list_all_default_bedrock_quotas(sq_client: Any, region: str) -> list[dict[str, Any]]:
    cached = _DEFAULT_BEDROCK_CACHE.get(region)
    if cached is not None:
        return cached

    quotas: list[dict[str, Any]] = []
    token: str | None = None
    while True:
        kwargs: dict[str, Any] = {"ServiceCode": "bedrock", "MaxResults": 100}
        if token:
            kwargs["NextToken"] = token
        resp = sq_client.list_aws_default_service_quotas(**kwargs)
        quotas.extend(resp.get("Quotas") or [])
        token = resp.get("NextToken")
        if not token:
            break

    _DEFAULT_BEDROCK_CACHE[region] = quotas
    return quotas


def _list_all_applied_bedrock_quotas(sq_client: Any) -> list[dict[str, Any]]:
    quotas: list[dict[str, Any]] = []
    token: str | None = None
    while True:
        kwargs: dict[str, Any] = {"ServiceCode": "bedrock", "MaxResults": 100}
        if token:
            kwargs["NextToken"] = token
        resp = sq_client.list_service_quotas(**kwargs)
        quotas.extend(resp.get("Quotas") or [])
        token = resp.get("NextToken")
        if not token:
            break
    return quotas


def _metric_matches(quota_name: str, metric: str) -> bool:
    name = quota_name.lower()
    if metric == "tpm":
        return "tokens per minute" in name or "tpm" in name
    if metric == "rpm":
        return "requests per minute" in name or "rpm" in name
    if metric == "daily":
        return (
            "tokens per day" in name
            or "per day" in name
            or "daily" in name
            or "24-hour" in name
        )
    return False


def _scope_rank(quota_name: str) -> int:
    """Prefer Global cross-region > Cross-region > other."""
    name = quota_name.lower()
    if "global" in name:
        return 0
    if "cross-region" in name or "cross region" in name:
        return 1
    return 2


def _find_quota_match(
    spec: dict[str, Any],
    metric: str,
    quotas: list[dict[str, Any]],
) -> dict[str, Any] | None:
    known_code = (KNOWN_QUOTA_CODES.get(spec["key"]) or {}).get(metric)
    if known_code:
        for q in quotas:
            if q.get("QuotaCode") == known_code:
                return q

    patterns = [re.compile(p, re.I) for p in spec["patterns"]]
    excludes = [re.compile(e, re.I) for e in spec.get("exclude", [])]

    candidates: list[dict[str, Any]] = []
    for q in quotas:
        qname = q.get("QuotaName") or ""
        if not _metric_matches(qname, metric):
            continue
        if not any(p.search(qname) for p in patterns):
            continue
        if any(e.search(qname) for e in excludes):
            continue
        candidates.append(q)

    if not candidates:
        return None
    candidates.sort(key=lambda q: _scope_rank(q.get("QuotaName") or ""))
    return candidates[0]


def _get_sagemaker_notebook_quota(sq_client: Any) -> dict[str, int | None]:
    svc, qc = QUOTA_SAGEMAKER_NOTEBOOK
    applied: int | None = None
    default: int | None = None
    try:
        resp = sq_client.get_service_quota(ServiceCode=svc, QuotaCode=qc)
        val = (resp.get("Quota") or {}).get("Value")
        if val is not None:
            applied = int(val)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code != "NoSuchResourceException":
            log.warning("get_service_quota(%s, %s) failed: %s", svc, qc, code)
    try:
        resp = sq_client.get_aws_default_service_quota(ServiceCode=svc, QuotaCode=qc)
        val = (resp.get("Quota") or {}).get("Value")
        if val is not None:
            default = int(val)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        log.warning("get_aws_default_service_quota(%s, %s) failed: %s", svc, qc, code)
    return {"applied": applied, "default": default}


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


def get_bedrock_info(creds: Creds, region: str) -> dict[str, Any]:
    """Build the data payload for the Bedrock permissions modal (us-east-1)."""
    if not region:
        raise BadRequest("missing 'region' string")

    sq = get_client(creds, "service-quotas", region)

    try:
        default_quotas = _list_all_default_bedrock_quotas(sq, region)
        applied_quotas = _list_all_applied_bedrock_quotas(sq)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "Unknown")
        msg = e.response.get("Error", {}).get("Message", str(e))
        if code in {"AccessDenied", "AccessDeniedException"}:
            raise BadRequest(
                "无权读取 Service Quotas (需要 servicequotas:ListServiceQuotas / ListAWSDefaultServiceQuotas 权限)"
            ) from e
        raise UpstreamError(f"Service Quotas 查询失败: {code} - {msg}") from e

    applied_by_code: dict[str, dict[str, Any]] = {
        q["QuotaCode"]: q for q in applied_quotas if q.get("QuotaCode")
    }

    claude_models: list[dict[str, Any]] = []
    for spec in BEDROCK_MODEL_SPECS:
        pairs: dict[str, dict[str, int | None] | None] = {
            "tpm": None,
            "daily": None,
            "rpm": None,
        }
        for metric in spec["metrics"]:
            def_q = _find_quota_match(spec, metric, default_quotas)
            app_q = None
            if def_q and def_q.get("QuotaCode") in applied_by_code:
                app_q = applied_by_code[def_q["QuotaCode"]]
            else:
                app_q = _find_quota_match(spec, metric, applied_quotas)

            def_val = (
                int(def_q["Value"])
                if def_q and def_q.get("Value") is not None
                else None
            )
            app_val = (
                int(app_q["Value"])
                if app_q and app_q.get("Value") is not None
                else None
            )
            pairs[metric] = {"applied": app_val, "default": def_val}

        # Ensure `tpm` is always an object for UI consistency
        if pairs["tpm"] is None:
            pairs["tpm"] = {"applied": None, "default": None}

        claude_models.append(
            {
                "name": spec["name"],
                "id": spec["inference_profile_id"],
                "console_url": (
                    "https://console.aws.amazon.com/bedrock/home"
                    f"?region={region}#/model-catalog/serverless/{spec['foundation_model_id']}"
                ),
                "tpm": pairs["tpm"],
                "daily": pairs["daily"],
                "rpm": pairs["rpm"],
            }
        )

    sagemaker = _get_sagemaker_notebook_quota(sq)

    return {
        "region": region,
        "sagemaker_notebook": sagemaker,
        "claude_opus_models": claude_models,
    }


def get_use_case(creds: Creds, region: str = "us-east-1") -> dict[str, Any]:
    """Check whether a Bedrock model-access Use Case has been submitted."""
    bedrock = get_client(creds, "bedrock", region)
    try:
        resp = bedrock.get_use_case_for_model_access()
        raw = resp.get("formData")
        parsed: Any = None
        if isinstance(raw, (bytes, bytearray)):
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except Exception:  # noqa: BLE001
                parsed = raw.decode("utf-8", errors="replace")
        elif isinstance(raw, str):
            try:
                parsed = json.loads(raw)
            except Exception:  # noqa: BLE001
                parsed = raw
        return {"submitted": True, "form_data": parsed}
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "Unknown")
        msg = e.response.get("Error", {}).get("Message", str(e))
        if code == "ResourceNotFoundException":
            return {"submitted": False, "form_data": None}
        if code in {"AccessDenied", "AccessDeniedException"}:
            raise BadRequest("无权查询 Use Case (需要 bedrock:GetUseCaseForModelAccess)") from e
        raise UpstreamError(f"get_use_case_for_model_access failed: {code} - {msg}") from e


def submit_use_case(
    creds: Creds,
    region: str,
    form_data: dict[str, Any],
) -> dict[str, Any]:
    """Submit Bedrock Anthropic model-access Use Case form."""
    company_name = str(form_data.get("companyName") or "").strip()
    company_website = str(form_data.get("companyWebsite") or "").strip()
    intended_users = str(form_data.get("intendedUsers") or "0").strip()
    industry = str(form_data.get("industryOption") or "Technology").strip()
    use_cases = str(form_data.get("useCases") or "").strip()
    if not company_name or not company_website or not use_cases:
        raise BadRequest("请填写公司名称、网站和使用场景说明")

    payload = json.dumps(
        {
            "companyName": company_name,
            "companyWebsite": company_website,
            "intendedUsers": intended_users,
            "industryOption": industry,
            "otherIndustryOption": str(form_data.get("otherIndustryOption") or ""),
            "useCases": use_cases,
        }
    ).encode("utf-8")

    bedrock = get_client(creds, "bedrock", region)
    try:
        bedrock.put_use_case_for_model_access(formData=payload)
        return {"ok": True, "submitted": True}
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "Unknown")
        msg = e.response.get("Error", {}).get("Message", str(e))
        if code in {"AccessDenied", "AccessDeniedException"}:
            raise BadRequest("无权提交 Use Case (需要 bedrock:PutUseCaseForModelAccess)") from e
        raise UpstreamError(f"put_use_case_for_model_access failed: {code} - {msg}") from e


def create_bedrock_api_key(
    creds: Creds,
    user_name: str | None = None,
    expire_days: int | None = None,
) -> dict[str, Any]:
    """Create a Bedrock service-specific credential (API Key) via IAM.

    If the caller is an IAM user (`:user/...`), attaches the credential to that
    user (unless `user_name` is explicitly provided). If the caller is Root,
    ensures `bedrock-api-user` exists with `AmazonBedrockFullAccess`.
    """
    iam = get_client(creds, "iam", "us-east-1")
    target_user = (user_name or "").strip()

    if not target_user:
        sts = get_client(creds, "sts", "us-east-1")
        arn = sts.get_caller_identity().get("Arn", "")
        if ":user/" in arn:
            target_user = arn.rsplit("/", 1)[-1]
        else:
            target_user = "bedrock-api-user"
            try:
                iam.get_user(UserName=target_user)
            except ClientError as e:
                if e.response.get("Error", {}).get("Code") == "NoSuchEntity":
                    iam.create_user(UserName=target_user)
                else:
                    raise UpstreamError(f"iam.get_user failed: {e}") from e
            try:
                iam.attach_user_policy(
                    UserName=target_user,
                    PolicyArn="arn:aws:iam::aws:policy/AmazonBedrockFullAccess",
                )
            except ClientError:
                pass  # best-effort policy attach

    kwargs: dict[str, Any] = {
        "UserName": target_user,
        "ServiceName": "bedrock.amazonaws.com",
    }
    if expire_days is not None and expire_days > 0:
        kwargs["CredentialAgeDays"] = int(expire_days)

    try:
        resp = iam.create_service_specific_credential(**kwargs)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "Unknown")
        msg = e.response.get("Error", {}).get("Message", str(e))
        if code in {"AccessDenied", "AccessDeniedException"}:
            raise BadRequest("无权创建 Bedrock API Key (需要 iam:CreateServiceSpecificCredential)") from e
        raise UpstreamError(f"create_service_specific_credential failed: {code} - {msg}") from e

    cred = resp.get("ServiceSpecificCredential") or {}
    exp = cred.get("ExpirationDate")
    return {
        "user_name": target_user,
        "credential_id": cred.get("ServiceSpecificCredentialId"),
        "alias": cred.get("ServiceCredentialAlias"),
        "api_key": cred.get("ServiceCredentialSecret") or cred.get("ServicePassword"),
        "service_user_name": cred.get("ServiceUserName"),
        "expiration": exp.isoformat() if hasattr(exp, "isoformat") else exp,
    }
