"""
Region utilities.

We cache the opted-in region list per-account in the Lambda execution environment
with a short TTL so newly enabled regions appear automatically without waiting
for a cold start.
"""

from __future__ import annotations

import time

from src.aws.clients import Creds, get_client

# us-east-1 is always available and is where we ask for "list me all regions".
_BOOTSTRAP_REGION = "us-east-1"
_CACHE_TTL_SECONDS = 600.0  # 10 minutes

# cache_key -> (expires_at_monotonic, regions)
_REGION_CACHE: dict[str, tuple[float, list[str]]] = {}


def list_opted_in_regions(creds: Creds, refresh: bool = False) -> list[str]:
    """Return regions the account has opted into, plus always-on regions.

    Set `refresh=True` to bypass the per-execution-env cache (used after the
    user explicitly enables a new region in the AWS console).
    """
    cache_key = creds.cache_key
    now = time.monotonic()
    if not refresh:
        entry = _REGION_CACHE.get(cache_key)
        if entry is not None and entry[0] > now:
            return entry[1]

    ec2 = get_client(creds, "ec2", _BOOTSTRAP_REGION)
    # AllRegions=False filters to opted-in + always-on
    resp = ec2.describe_regions(AllRegions=False)
    regions = sorted(r["RegionName"] for r in resp["Regions"])
    _REGION_CACHE[cache_key] = (now + _CACHE_TTL_SECONDS, regions)
    return regions


def invalidate_region_cache(creds: Creds) -> None:
    """Drop cached opted-in regions for a single credential set."""
    _REGION_CACHE.pop(creds.cache_key, None)


def clear_region_cache() -> None:
    _REGION_CACHE.clear()
