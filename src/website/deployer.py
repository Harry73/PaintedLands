import contextlib
import os
import paramiko
import scp
import sys
import time
from pathlib import Path


CURRENT_PATH = os.path.dirname(os.path.realpath(sys.argv[0]))
GENERATED_HTML_PATH = os.path.join(CURRENT_PATH, 'html', 'generated')
GENERATED_RULEBOOK_PATH = os.path.join(GENERATED_HTML_PATH, 'PaintedLands.html')
GENERATED_STYLE_PATH = os.path.join(GENERATED_HTML_PATH, 'style.css')

LOCAL_STYLE_SHEET = 'style.css'
REMOTE_STYLE_SHEET = "{{ url_for('static', filename='painted_lands/style.css') }}"

KEY_FILE = 'kouhai.pem'
TIMEOUT_SEC = 60


class Server:
    def __init__(self, hostname: str, user: str, **connect_args):
        self.hostname = hostname
        self.user = user
        self.remote_base_path = Path(f"/home/{self.user}/kouhai")
        self.connect_args = connect_args
        self.ssh_client: Optional[paramiko.SSHClient] = None
        self.scp_client: Optional[scp.SCPClient] = None

    @contextlib.contextmanager
    def connect(self):
        try:
            self.ssh_client = paramiko.SSHClient()
            self.ssh_client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            self.ssh_client.connect(hostname=self.hostname, username=self.user, timeout=TIMEOUT_SEC,
                                    **self.connect_args)

            self.scp_client = scp.SCPClient(self.ssh_client.get_transport(), socket_timeout=TIMEOUT_SEC)
            yield
        finally:
            if self.scp_client:
                self.scp_client.close()
            if self.ssh_client:
                self.ssh_client.close()

    def restart(self, log):
        assert self.ssh_client is not None, "connect() must be called first"
        self.ssh_client.exec_command("sudo systemctl restart kouhai")
        log(f"Restarted kouhai on {self.hostname}")

    def upload(self, local_path: Path, remote_path: Path, log):
        assert self.scp_client is not None, "connect() must be called first"
        log(f"Copying local {local_path} to remote {remote_path.as_posix()}")
        self.scp_client.put(local_path, remote_path=remote_path.as_posix())


def _swap(file_path, text_to_replace, replacement_text):
    with open(file_path, 'r', encoding='utf8') as f:
        html = f.read()

    html = html.replace(text_to_replace, replacement_text)

    with open(file_path, 'w+', encoding='utf8') as f:
        f.write(html)


def deploy(log):
    servers = [
        Server(hostname="...", user="ubuntu", pkey=paramiko.RSAKey.from_private_key_file(KEY_FILE)),
    ]

    # Swap out the style sheet inclusion with one that flask will understand
    _swap(GENERATED_RULEBOOK_PATH, LOCAL_STYLE_SHEET, REMOTE_STYLE_SHEET)

    try:
        for server in servers:
            with server.connect():
                server.upload(GENERATED_RULEBOOK_PATH, server.remote_base_path / "templates" / "painted_lands" / "PaintedLands.html", log)
                server.upload(GENERATED_STYLE_PATH, server.remote_base_path / "static" / "painted_lands" / "style.css", log)
                server.restart(log)

    except Exception:
        raise Exception('Failed uploading files, likely a network error. Regenerate files before re-uploading.')
    else:
        log('Updated website')
    finally:
        # Revert style file
        _swap(GENERATED_RULEBOOK_PATH, REMOTE_STYLE_SHEET, LOCAL_STYLE_SHEET)
