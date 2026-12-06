"""Validate the five monkey emoji excluded from public contributions."""

UNSUPPORTED_PUBLIC_EMOJI = frozenset("🐒🐵🙈🙉🙊")


class UnsupportedPublicEmoji(ValueError):
    def __init__(self):
        super().__init__("Remove the monkey emoji and try again.")


def has_unsupported_public_emoji(text):
    return not UNSUPPORTED_PUBLIC_EMOJI.isdisjoint(text)


def validate_public_emoji(text):
    if has_unsupported_public_emoji(text):
        raise UnsupportedPublicEmoji()
