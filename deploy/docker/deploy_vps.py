#!/usr/bin/env python3
"""Deploy SophyGo to a VPS as a Docker container.

Builds the image locally (Docker required on the machine running this script),
transfers it over SSH, and starts it via docker compose on the VPS.

Usage:
    python3 deploy/docker/deploy_vps.py
    python3 deploy/docker/deploy_vps.py --host SophyGoYandex --api telegram
    python3 deploy/docker/deploy_vps.py --skip-build

Environment variables:
    VPS_HOST     SSH alias/host (default: SophyGoYandex)
    REMOTE_DIR   remote directory (default: /opt/sophygo)
    API_KIND     telegram or max (default: telegram)
    IMAGE_TAG    docker image tag (default: latest)
"""

from __future__ import annotations

import argparse
import os
import shlex
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_HOST = os.environ.get("VPS_HOST", "SophyGoYandex")
DEFAULT_REMOTE = os.environ.get("REMOTE_DIR", "/opt/sophygo")
DEFAULT_API = os.environ.get("API_KIND", "telegram")
DEFAULT_TAG = os.environ.get("IMAGE_TAG", "latest")


def log(msg: str) -> None:
    print(f"[deploy-docker] {msg}", flush=True)


def fail(msg: str) -> "NoReturn":  # type: ignore[name-defined]
    print(f"[deploy-docker] ERROR: {msg}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    log("$ " + " ".join(shlex.quote(c) for c in cmd))
    return subprocess.run(cmd, check=True, **kwargs)


def ssh(host: str, remote_cmd: str) -> None:
    run(["ssh", host, remote_cmd])


def main() -> int:
    parser = argparse.ArgumentParser(description="Deploy SophyGo Docker container to VPS")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--remote-dir", default=DEFAULT_REMOTE)
    parser.add_argument("--api", choices=("telegram", "max"), default=DEFAULT_API)
    parser.add_argument("--tag", default=DEFAULT_TAG)
    parser.add_argument("--skip-build", action="store_true")
    parser.add_argument("--skip-nginx", action="store_true", help="Do not install nginx config")
    args = parser.parse_args()

    host = args.host
    remote = args.remote_dir.rstrip("/")
    image = f"sophygo:{args.tag}"
    tar_name = f"sophygo-{args.tag}.tar"
    local_tar = ROOT / "scripts" / ".run" / tar_name
    local_tar.parent.mkdir(parents=True, exist_ok=True)

    env_file = ROOT / ".env.production"
    if not env_file.is_file():
        fail(f"missing {env_file}; create it from backend/.env with production values")

    if not args.skip_build:
        log(f"building image {image} (api={args.api})")
        run([
            "docker", "build",
            "--platform", "linux/amd64",
            "--build-arg", f"API_KIND={args.api}",
            "-t", image,
            str(ROOT),
        ])

    log(f"saving image to {local_tar}")
    run(["docker", "save", "-o", str(local_tar), image])

    log(f"preparing remote dirs on {host}:{remote}")
    ssh(host, f"mkdir -p {shlex.quote(remote)} {shlex.quote(remote + '/deploy/docker')} {shlex.quote(remote + '/data')}")

    log("uploading artifacts")
    run(["rsync", "-az", "--progress", str(local_tar), f"{host}:{remote}/{tar_name}"])
    run(["rsync", "-az", str(env_file), f"{host}:{remote}/.env.production"])
    run(["rsync", "-az", str(ROOT / "docker-compose.yml"), f"{host}:{remote}/docker-compose.yml"])
    run(["rsync", "-az", str(ROOT / "deploy" / "docker" / "nginx-sophygo-docker.conf"),
         f"{host}:{remote}/deploy/docker/nginx-sophygo-docker.conf"])

    log("loading image and starting container")
    remote_cmd = " && ".join([
        f"cd {shlex.quote(remote)}",
        f"docker load -i {shlex.quote(tar_name)}",
        f"IMAGE_TAG={shlex.quote(args.tag)} APP_PORT=8080 BIND_IP=127.0.0.1 docker compose up -d --force-recreate --remove-orphans",
        "docker image prune -f",
        f"rm -f {shlex.quote(tar_name)}",
    ])
    ssh(host, remote_cmd)

    if not args.skip_nginx:
        log("installing nginx config")
        nginx_cmd = " && ".join([
            f"sudo install -m 0644 {shlex.quote(remote + '/deploy/docker/nginx-sophygo-docker.conf')} /etc/nginx/sites-available/sophygo",
            "sudo ln -sfn /etc/nginx/sites-available/sophygo /etc/nginx/sites-enabled/sophygo",
            "sudo nginx -t",
            "sudo systemctl reload nginx || sudo systemctl restart nginx",
        ])
        ssh(host, nginx_cmd)

    log("checking service")
    ssh(host, f"cd {shlex.quote(remote)} && docker compose ps && curl -fsS http://127.0.0.1:8080/healthz && echo")
    log("done")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
