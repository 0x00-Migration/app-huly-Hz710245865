#!/usr/bin/env python3
"""Pull a Docker Hub (or GHCR) image and extract selected paths, without docker."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ACCEPT = ",".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    ]
)


def parse_image(ref: str) -> tuple[str, str, str]:
    # [registry/]repo[:tag]
    if "://" in ref:
        raise ValueError("image must not include a scheme")
    tag = "latest"
    if "@" in ref:
        raise ValueError("digests are passed separately")
    if ":" in ref.rsplit("/", 1)[-1]:
        ref, tag = ref.rsplit(":", 1)
    if ref.startswith("docker.io/"):
        ref = ref[len("docker.io/") :]
    registry = "registry-1.docker.io"
    repo = ref
    if "/" in ref and ref.split("/")[0] in {"ghcr.io", "quay.io", "gcr.io"} or (
        "." in ref.split("/")[0]
    ):
        first, rest = ref.split("/", 1)
        if first == "ghcr.io":
            registry = "ghcr.io"
            repo = rest
        elif first == "docker.io":
            registry = "registry-1.docker.io"
            repo = rest
        elif "." in first:
            registry = first
            repo = rest
    if registry == "registry-1.docker.io" and "/" not in repo:
        repo = "library/" + repo
    return registry, repo, tag


def http_json(url: str, headers: dict[str, str]) -> tuple[dict, bytes, dict[str, str]]:
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=120) as resp:
        body = resp.read()
        hdrs = {k.lower(): v for k, v in resp.headers.items()}
    return json.loads(body.decode()), body, hdrs


class DropAuthOnRedirect(urllib.request.HTTPRedirectHandler):
    """Docker Hub signs blob URLs and 302s to a CDN that rejects Authorization."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is None:
            return None
        # Strip hop-by-hop auth when the host changes.
        try:
            old_host = urllib.parse.urlparse(req.full_url).netloc
            new_host = urllib.parse.urlparse(new.full_url).netloc
        except Exception:
            old_host = new_host = ""
        if old_host != new_host:
            for k in list(new.headers.keys()):
                if k.lower() in {"authorization", "www-authenticate"}:
                    del new.headers[k]
        return new


_OPENER = urllib.request.build_opener(DropAuthOnRedirect)


def http_bytes(url: str, headers: dict[str, str], dest: Path | None = None) -> bytes | None:
    req = urllib.request.Request(url, headers=headers)
    with _OPENER.open(req, timeout=600) as resp:
        if dest is None:
            return resp.read()
        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("wb") as f:
            shutil.copyfileobj(resp, f)
        return None


def auth_token(registry: str, repo: str, www_auth: str | None = None) -> str | None:
    # Docker Hub: https://auth.docker.io/token?service=registry.docker.io&scope=repository:REPO:pull
    if registry == "registry-1.docker.io":
        url = (
            "https://auth.docker.io/token?service=registry.docker.io&scope="
            + urllib.parse.quote(f"repository:{repo}:pull")
        )
        data, _, _ = http_json(url, {"User-Agent": "huly-dopame-extractor"})
        return data["token"]
    if www_auth and www_auth.lower().startswith("bearer "):
        parts = {}
        for item in www_auth[7:].split(","):
            if "=" in item:
                k, v = item.split("=", 1)
                parts[k.strip()] = v.strip().strip('"')
        realm = parts.get("realm")
        service = parts.get("service", "")
        scope = parts.get("scope", f"repository:{repo}:pull")
        if not realm:
            return None
        q = urllib.parse.urlencode({"service": service, "scope": scope})
        data, _, _ = http_json(f"{realm}?{q}", {"User-Agent": "huly-dopame-extractor"})
        return data.get("token") or data.get("access_token")
    return None


def get_manifest(registry: str, repo: str, tag: str, token: str | None) -> dict:
    headers = {"Accept": ACCEPT, "User-Agent": "huly-dopame-extractor"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    url = f"https://{registry}/v2/{repo}/manifests/{tag}"
    try:
        data, _, _ = http_json(url, headers)
        return data
    except urllib.error.HTTPError as e:
        if e.code == 401:
            www = e.headers.get("Www-Authenticate") or e.headers.get("WWW-Authenticate")
            token = auth_token(registry, repo, www)
            if not token:
                raise
            headers["Authorization"] = f"Bearer {token}"
            data, _, _ = http_json(url, headers)
            return data
        raise


def pick_amd64(manifest: dict, registry: str, repo: str, token: str | None) -> dict:
    media = manifest.get("mediaType", "")
    if "manifest.list" in media or "image.index" in media or "manifests" in manifest and "layers" not in manifest:
        for m in manifest.get("manifests", []):
            plat = m.get("platform") or {}
            if plat.get("os") == "linux" and plat.get("architecture") in {"amd64", "x86_64"}:
                digest = m["digest"]
                return get_manifest(registry, repo, digest, token)
        raise RuntimeError("no linux/amd64 manifest in index")
    return manifest


def download_blob(registry: str, repo: str, digest: str, token: str | None, dest: Path) -> None:
    headers = {"User-Agent": "huly-dopame-extractor"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    url = f"https://{registry}/v2/{repo}/blobs/{digest}"
    if dest.exists() and dest.stat().st_size > 0:
        return
    tmp = dest.with_suffix(dest.suffix + ".part")
    try:
        http_bytes(url, headers, tmp)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            www = e.headers.get("Www-Authenticate") or e.headers.get("WWW-Authenticate")
            token = auth_token(registry, repo, www)
            headers["Authorization"] = f"Bearer {token}"
            http_bytes(url, headers, tmp)
        else:
            raise
    tmp.replace(dest)


def safe_join(root: Path, name: str) -> Path | None:
    # unpack path, reject escape
    name = name.lstrip("/")
    if name.startswith(".wh.") or "/.wh." in name:
        return root / name  # handled by caller
    dest = (root / name).resolve()
    try:
        dest.relative_to(root.resolve())
    except ValueError:
        return None
    return dest


def apply_layer(layer_tar: Path, dest_root: Path, only: list[str] | None) -> None:
    prefixes = [p.lstrip("/") for p in (only or [])]
    def wanted(name: str) -> bool:
        if not prefixes:
            return True
        n = name.lstrip("./")
        for p in prefixes:
            if n == p or n.startswith(p.rstrip("/") + "/"):
                return True
            # also allow parent dirs for mkdir
        return False

    opener = layer_tar
    with tarfile.open(layer_tar, "r:*") as tar:
        for member in tar:
            name = member.name.lstrip("./")
            base = os.path.basename(name)
            parent = os.path.dirname(name)
            # whiteout
            if base.startswith(".wh."):
                target = base[4:]
                path = dest_root / parent / target
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path, ignore_errors=True)
                else:
                    path.unlink(missing_ok=True)
                continue
            if not wanted(name) and not any(
                p.startswith(name.rstrip("/") + "/") for p in prefixes
            ):
                continue
            dest = safe_join(dest_root, name)
            if dest is None:
                continue
            if member.issym():
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.exists() or dest.is_symlink():
                    dest.unlink()
                dest.symlink_to(member.linkname)
            elif member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                src = tar.extractfile(member)
                if src is None:
                    continue
                with dest.open("wb") as f:
                    shutil.copyfileobj(src, f)
                os.chmod(dest, member.mode)
            # skip devices


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("image", help="e.g. hardcoreeng/account:v0.7.426")
    ap.add_argument("--out", required=True, help="directory to extract into (image root)")
    ap.add_argument("--only", action="append", default=[], help="only extract this path (repeatable)")
    ap.add_argument("--cache", default=str(Path.home() / ".cache" / "huly-docker-layers"))
    args = ap.parse_args()

    registry, repo, tag = parse_image(args.image)
    print(f"pull {registry}/{repo}:{tag}", flush=True)
    token = auth_token(registry, repo)
    manifest = get_manifest(registry, repo, tag, token)
    manifest = pick_amd64(manifest, registry, repo, token)
    layers = manifest.get("layers") or []
    if not layers:
        print("manifest has no layers:", json.dumps(manifest)[:500], file=sys.stderr)
        return 1
    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    for i, layer in enumerate(layers, 1):
        digest = layer["digest"]
        media = layer.get("mediaType", "")
        fname = digest.replace(":", "_")
        blob = cache / fname
        print(f"  layer {i}/{len(layers)} {digest[:19]} {layer.get('size', 0)} bytes", flush=True)
        download_blob(registry, repo, digest, token, blob)
        apply_layer(blob, out, args.only or None)
    print(f"extracted to {out}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
