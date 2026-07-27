"""Stand-in for ``agy auth login`` in tests.

Simulates the device-code OAuth flow agy shows in headless mode: print an
authorization URL, read the pasted code from stdin, exit 0 on the good code and
non-zero on anything else. Python (not bash) so it runs identically under a
pseudo-TTY on Linux and plain pipes on Windows. ``sys.stdout.flush()`` matters
under pipes, where stdout is block-buffered and the reader would otherwise wait
forever for the URL line."""
import sys

GOOD = "GOODCODE"
print("Sign in by opening this URL, then paste the code back here:")
print("https://oauth.example.device/usercode?code=ABC123")
sys.stdout.flush()
try:
    line = input()
except EOFError:
    line = ""
sys.stdout.flush()
if line.strip() == GOOD:
    print("Login successful.")
    sys.exit(0)
print("Invalid code.")
sys.exit(1)
