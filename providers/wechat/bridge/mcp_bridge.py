"""Private stdio bridge for the pinned local reader; never launches key preparation."""
import asyncio
import hashlib
import json
import mimetypes
import os
import re
import stat
import sys
import tempfile
from pathlib import Path
from contextlib import AsyncExitStack
from app_data_access import DirectoryAccess, AccessRequired

TOOLS = frozenset({'status', 'sessions', 'timeline', 'read_events', 'read_attachments'})
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
MAX_ATTACHMENTS_PER_MESSAGE = 8
ATTACHMENT_KINDS = frozenset({'image', 'file', 'video', 'voice', 'sticker'})
EXTRA_MIME_BY_EXT = {
    '.md': 'text/markdown',
    '.markdown': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.tsv': 'text/tab-separated-values',
    '.yaml': 'text/yaml',
    '.yml': 'text/yaml',
    '.webp': 'image/webp',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.avif': 'image/avif',
    '.m4a': 'audio/mp4',
    '.opus': 'audio/ogg',
    '.amr': 'audio/amr',
    '.silk': 'application/octet-stream',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
EXT_BY_MIME = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'application/pdf': '.pdf',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'audio/wav': '.wav',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
}


def emit(value):
    print(json.dumps(value, ensure_ascii=False, separators=(',', ':')), flush=True)


def identifier(value, fallback):
    return value if isinstance(value, str) and re.fullmatch(r'[\w.:-]{1,100}', value) else fallback


def failure(error, phase):
    # Keep the real exception class/errno and failing operation. Exception text
    # from upstream may contain message bodies or key bytes and is not a log API.
    return {'ok': False, 'phase': phase, 'code': error.code if isinstance(error, AccessRequired) else type(error).__name__,
            'cause': str(error.errno) if isinstance(error, OSError) and error.errno is not None else type(error).__name__}


def payload(result):
    if isinstance(result.structuredContent, dict):
        return result.structuredContent
    for block in result.content:
        if block.type == 'text':
            try:
                value = json.loads(block.text)
                if isinstance(value, dict):
                    return value
            except ValueError:
                pass
    return {'ok': False, 'error': {'code': 'invalid_result'}}


def identity(config):
    account = json.loads(Path(config['key_config']).read_text())
    return hashlib.sha256(json.dumps([account['wxid'], account['db_root']]).encode()).hexdigest()


def read_scope(tool, args, data):
    if tool != 'read_events' or args.get('talker') or args.get('chat'):
        return data
    return {'cursor': data.get('cursor'), 'query': data.get('query'),
            'events': [{'session': {'username': event.get('session', {}).get('username')}}
                       for event in data.get('events', [])]}


def safe_attachment_ext(filename, mime_type):
    ext = Path(filename).suffix.lower()
    if re.fullmatch(r'\.[a-z0-9]{1,12}', ext):
        return ext
    return EXT_BY_MIME.get(mime_type, '')


def safe_attachment_name(filename, fallback_kind, ext):
    base = Path(filename).name
    cleaned = re.sub(r'[\x00-\x1f\x7f\\/]+', '_', base).strip()
    if cleaned in {'', '.', '..'}:
        return f'{fallback_kind}{ext}'
    return cleaned[:200]


def sniff_mime(head, filename):
    ext = Path(filename).suffix.lower()
    if head.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if head.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if head[:6] in {b'GIF87a', b'GIF89a'}:
        return 'image/gif'
    if len(head) >= 12 and head[:4] == b'RIFF' and head[8:12] == b'WEBP':
        return 'image/webp'
    if head.startswith(b'BM'):
        return 'image/bmp'
    if head.startswith(b'%PDF-'):
        return 'application/pdf'
    if len(head) >= 12 and head[:4] == b'RIFF' and head[8:12] == b'WAVE':
        return 'audio/wav'
    if head.startswith(b'OggS'):
        return 'audio/ogg'
    if len(head) >= 12 and head[4:8] == b'ftyp':
        return 'audio/mp4' if ext == '.m4a' else 'video/mp4'
    if head.startswith(b'ID3') or (len(head) >= 2 and head[0] == 0xff and (head[1] & 0xe0) == 0xe0):
        return 'audio/mpeg'
    guessed = EXTRA_MIME_BY_EXT.get(ext) or mimetypes.guess_type(filename)[0]
    if head.startswith(b'PK\x03\x04'):
        return guessed or 'application/zip'
    if head.startswith(b'\x1f\x8b'):
        return guessed or 'application/gzip'
    return guessed or 'application/octet-stream'


def classify_attachment_kind(raw_kind, mime_type, ext):
    if raw_kind == 'sticker':
        return 'sticker'
    if mime_type.startswith('image/'):
        return 'image'
    if mime_type.startswith('video/'):
        return 'video'
    if mime_type.startswith('audio/') or ext in {'.silk', '.amr'}:
        return 'voice'
    return raw_kind if raw_kind in ATTACHMENT_KINDS else 'file'


def stage_attachment(source_path, allowed_roots, cache_dir, raw_kind):
    if not isinstance(source_path, str) or not source_path:
        return None
    try:
        source = Path(source_path).resolve(strict=True)
    except OSError as error:
        if error.errno in {1, 13}:
            raise
        return None
    if not any(source.is_relative_to(root) for root in allowed_roots):
        return None
    fd = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None
        if info.st_size > MAX_ATTACHMENT_BYTES:
            return ('skipped', {
                'name': safe_attachment_name(source.name, raw_kind, ''),
                'size': info.st_size,
                'reason': 'too_large',
            })
        cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp_fd, tmp_path = tempfile.mkstemp(prefix='.attach-', dir=cache_dir)
        hasher = hashlib.sha256()
        head = b''
        total = 0
        try:
            with os.fdopen(fd, 'rb') as reader, os.fdopen(tmp_fd, 'wb') as writer:
                fd = -1
                while True:
                    chunk = reader.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_ATTACHMENT_BYTES:
                        return ('skipped', {
                            'name': safe_attachment_name(source.name, raw_kind, ''),
                            'size': total,
                            'reason': 'too_large',
                        })
                    if len(head) < 32:
                        head += chunk[:32 - len(head)]
                    hasher.update(chunk)
                    writer.write(chunk)
                writer.flush()
            digest = hasher.hexdigest()
            mime_type = sniff_mime(head, source.name)
            ext = safe_attachment_ext(source.name, mime_type)
            storage_name = f'{digest}{ext}'
            dest = cache_dir / storage_name
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, dest)
            tmp_path = None
            kind = classify_attachment_kind(raw_kind, mime_type, ext)
            return ('ok', {
                'id': digest,
                'name': safe_attachment_name(source.name, kind, ext),
                'kind': kind,
                'mimeType': mime_type,
                'size': total,
                'storageName': storage_name,
            })
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)
    finally:
        if fd >= 0:
            os.close(fd)


async def read_attachments(session, args, root, cache_dir, media_runtime_dir):
    talker = args.get('talker')
    local_id = args.get('local_id')
    if not isinstance(talker, str) or not talker.strip() or len(talker) > 512:
        return {'ok': False, 'error': {'code': 'chat_invalid'}}
    if type(local_id) is not int or local_id <= 0:
        return {'ok': False, 'error': {'code': 'message_invalid'}}
    allow_derived = args.get('allow_derived_write') is not False
    result = payload(await asyncio.wait_for(session.call_tool('message_media', {
        'chat': talker,
        'local_id': local_id,
        'allow_derived_write': False,
    }), 30))
    if result.get('ok') is not True:
        return result
    data = result.get('data') if isinstance(result.get('data'), dict) else {}
    addresses = data.get('addresses') if isinstance(data.get('addresses'), list) else []
    if not addresses and data.get('needs_derived_write') is True and allow_derived:
        retry = payload(await asyncio.wait_for(session.call_tool('message_media', {
            'chat': talker,
            'local_id': local_id,
            'allow_derived_write': True,
        }), 30))
        if retry.get('ok') is True and isinstance(retry.get('data'), dict):
            data = retry['data']
            addresses = data.get('addresses') if isinstance(data.get('addresses'), list) else []
    raw_kind = data.get('kind') if isinstance(data.get('kind'), str) else 'file'
    allowed_roots = [Path(root).resolve(strict=False), media_runtime_dir.resolve(strict=False)]
    attachments, skipped, seen = [], [], set()
    for address in addresses[:MAX_ATTACHMENTS_PER_MESSAGE]:
        staged = stage_attachment(address, allowed_roots, cache_dir, raw_kind)
        if not staged:
            continue
        status, item = staged
        if status == 'ok':
            if item['id'] not in seen:
                seen.add(item['id'])
                attachments.append(item)
        else:
            skipped.append(item)
    return {
        'ok': True,
        'data': {
            'kind': raw_kind,
            'attachments': attachments,
            'skipped': skipped,
            'truncated': bool(data.get('truncated')) or len(addresses) > MAX_ATTACHMENTS_PER_MESSAGE,
        },
    }


async def main():
    # Parse only provider-owned configuration. In particular, do not import or
    # initialize the upstream reader before restoring the user's OS grant.
    config = json.loads(Path(sys.argv[1]).read_text())
    access = DirectoryAccess(Path.cwd() / 'app-data-access.json')
    cache_dir = Path.cwd() / 'attachments'
    media_runtime_dir = Path.cwd() / 'media-runtime'
    stack = AsyncExitStack()
    session, session_account = None, None

    async def reader(db_root):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        env = os.environ.copy()
        env.update({
            'WECHAT_MCP_CLI_PATH': config['cli'], 'WECHAT_MCP_WCDB_LIB': config['wcdb'],
            'WECHAT_CLI_CONFIG': config['key_config'], 'WECHAT_CLI_STATE_DIR': config['metadata_state'],
            'WECHAT_CLI_STRICT_READ_ONLY': '1', 'WXKEY_NO_ELEVATE': '1',
            'WECHAT_MCP_RUNTIME_DIR': str(media_runtime_dir),
            'WECHAT_MCP_MEDIA_ROOTS': str(db_root),
            'WECHAT_MCP_ENABLE_MEDIA': '1',
            'WECHAT_MCP_ENABLE_DERIVED_WRITES': '1',
            'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONPATH': str(Path(config['project']) / 'src'),
        })
        for flag in ['OCR', 'FILE_TEXT', 'VOICE', 'NETWORK']:
            env['WECHAT_MCP_ENABLE_' + flag] = '0'
        params = StdioServerParameters(command=config['python'], args=['-B', '-m', 'wechat_cli_mcp.server'],
                                       cwd=config['project'], env=env)
        errlog = stack.enter_context(open(os.devnull, 'w'))
        stream = await stack.enter_async_context(stdio_client(params, errlog=errlog))
        opened = await stack.enter_async_context(ClientSession(*stream))
        await asyncio.wait_for(opened.initialize(), 30)
        return opened

    emit({'ready': True})
    try:
        while True:
            line = await asyncio.to_thread(sys.stdin.readline, 1024 * 1024)
            if not line:
                return
            request = json.loads(line)
            rid, tool, args = request['id'], request.get('tool'), request.get('input', {})
            if tool not in TOOLS and tool != 'authorize_data':
                emit({'id': rid, 'ok': False, 'phase': 'admission', 'code': 'tool_not_allowed'})
                continue
            try:
                account = identity(config)
                root = json.loads(Path(config['key_config']).read_text())['db_root']
                if session_account is not None and session_account != account:
                    await stack.aclose()
                    session, session_account = None, None
                    access.close()
                if tool == 'authorize_data':
                    # Host admission, not an arbitrary reader input flag, owns this
                    # operation. It is never forwarded to the upstream MCP server.
                    await stack.aclose()
                    session, session_account = None, None
                    access.request(account, root)
                    emit({'id': rid, 'ok': True, 'identity': account, 'data': {'authorized': True}})
                    continue
                access.acquire(account, root)
                if session is None:
                    session = await reader(root)
                    session_account = account
                if tool == 'read_attachments':
                    result = await read_attachments(session, args if isinstance(args, dict) else {}, root, cache_dir, media_runtime_dir)
                else:
                    result = payload(await asyncio.wait_for(session.call_tool(tool, args), 30))
                if identity(config) != account:
                    emit({'id': rid, 'ok': False, 'phase': tool, 'code': 'account_changed'})
                elif result.get('ok') is True:
                    emit({'id': rid, 'ok': True, 'identity': account,
                          'data': read_scope(tool, args, result.get('data', {}))})
                else:
                    error = result.get('error') or {}
                    raw_message = error.get('message') if isinstance(error, dict) and isinstance(error.get('message'), str) else ''
                    code = identifier(error.get('code') if isinstance(error, dict) else None, 'upstream_read_failed')
                    if code in {'PermissionError', 'permission_denied', 'EACCES', 'EPERM'}:
                        raise PermissionError()
                    if 'anchor message not found' in raw_message.lower():
                        code = 'cursor_not_found'
                    emit({'id': rid, 'ok': False, 'phase': tool, 'code': code})
            except Exception as error:
                # Close readers before ending their inherited directory scope.
                if isinstance(error, (AccessRequired, PermissionError)) or isinstance(error, OSError) and error.errno in {1, 13}:
                    await stack.aclose()
                    session, session_account = None, None
                    if not isinstance(error, AccessRequired):
                        access.invalidate()
                        error = AccessRequired()
                if session is None:
                    await stack.aclose()
                emit({'id': rid, **failure(error, tool)})
    finally:
        try:
            await stack.aclose()
        finally:
            access.close()


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except BaseException as error:
        emit({'startup': True, **failure(error, 'startup')})
        raise SystemExit(1)
