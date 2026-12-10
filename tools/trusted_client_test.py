"""Defensive address selection using a fictional proxy and TEST-NET addresses."""
from email.message import Message
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets/server"))
from trusted_client import resolve_client_address


class TrustedClientTest(unittest.TestCase):
    def setUp(self):
        self.peer = "192.0.2.8"

    def test_direct_and_untrusted_modes_use_the_socket(self):
        headers = {"CF-Connecting-IP": "203.0.113.18", "X-Forwarded-For": "198.51.100.32, 203.0.113.24"}
        self.assertEqual(resolve_client_address(self.peer, headers), self.peer)
        self.assertEqual(resolve_client_address(self.peer, headers, render_edge=True), self.peer)

    def test_render_uses_one_normalized_edge_ip_first(self):
        headers = Message()
        headers.add_header("cf-connecting-ip", "  ::ffff:203.0.113.18  ")
        headers.add_header("X-Forwarded-For", "198.51.100.32, 203.0.113.24")
        self.assertEqual(resolve_client_address(self.peer, headers, trust_proxy=True, render_edge=True), "203.0.113.18")

    def test_trusted_non_render_proxy_only_uses_its_final_forwarded_address(self):
        headers = {"CF-Connecting-IP": "203.0.113.18", "X-Forwarded-For": "198.51.100.32, 2001:0db8::12"}
        self.assertEqual(resolve_client_address(self.peer, headers, trust_proxy=True), "2001:db8::12")

    def test_missing_invalid_and_repeated_headers_fail_safely(self):
        for candidate in ("198.51.100.32,", "198.51.100.32, no address", "203.0.113.24:80", "fe80::1%local"):
            with self.subTest(candidate=candidate):
                self.assertEqual(resolve_client_address(self.peer, {"X-Forwarded-For": candidate}, trust_proxy=True), self.peer)
        headers = Message()
        headers.add_header("CF-Connecting-IP", "203.0.113.18")
        headers.add_header("CF-Connecting-IP", "203.0.113.19")
        headers.add_header("X-Forwarded-For", "198.51.100.32, 203.0.113.24")
        self.assertEqual(resolve_client_address(self.peer, headers, trust_proxy=True, render_edge=True), "203.0.113.24")
        headers.add_header("X-Forwarded-For", "203.0.113.30")
        self.assertEqual(resolve_client_address(self.peer, headers, trust_proxy=True, render_edge=True), self.peer)


if __name__ == "__main__":
    unittest.main()
