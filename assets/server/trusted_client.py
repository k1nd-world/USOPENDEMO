"""Select a canonical client IP from the application's trusted edge."""
from ipaddress import ip_address


def _canonical_ip(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > 64 or "%" in value:
        return None
    try:
        address = ip_address(value)
    except ValueError:
        return None
    return str(getattr(address, "ipv4_mapped", None) or address)


def _single_header(headers, name):
    if hasattr(headers, "get_all"):
        values = headers.get_all(name) or []
        return values[0] if len(values) == 1 else None
    return headers.get(name)


def resolve_client_address(peer, headers, *, trust_proxy=False, render_edge=False):
    """Return a client address suitable for security rate-limit keys.

    Use the Cloudflare address only when public Render ingress is known.
    Render's private network does not enforce that header. For another trusted
    reverse proxy, use only the last address it appended to the chain.
    """
    socket_address = _canonical_ip(peer) or "unknown"
    if not trust_proxy:
        return socket_address

    if render_edge:
        edge_address = _canonical_ip(_single_header(headers, "CF-Connecting-IP"))
        if edge_address:
            return edge_address

    forwarded = _single_header(headers, "X-Forwarded-For")
    suffix = forwarded.rsplit(",", 1)[-1] if isinstance(forwarded, str) else None
    return _canonical_ip(suffix) or socket_address
