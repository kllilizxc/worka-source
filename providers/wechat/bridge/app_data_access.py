"""User-selected, read-only macOS directory grants. No filesystem permission probes.

Only request() may present UI. restore() resolves a real OS bookmark without UI
or mounting volumes, and never substitutes a saved boolean for an OS grant.
The reader process owns the scope for the lifetime of its managed children.
"""
import base64
import ctypes as C
import json
import os
import stat
import sys
import tempfile
from pathlib import Path


class AccessRequired(Exception):
    code = 'app_data_access_required'


class AccessCancelled(AccessRequired):
    code = 'app_data_access_cancelled'


def normalized(path):
    if not isinstance(path, str) or not os.path.isabs(path):
        raise AccessRequired()
    # realpath/stat would touch the protected directory before consent.
    return os.path.normpath(path)


class MacDirectoryGrant:
    """Small public CoreFoundation/AppKit bridge; no PyObjC or private TCC API."""
    def __init__(self):
        if sys.platform != 'darwin':
            raise AccessRequired()
        self.cf = C.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
        p, n, b = C.c_void_p, C.c_long, C.c_bool
        signatures = {
            'CFRelease': (None, [p]),
            'CFDataCreate': (p, [p, p, n]),
            'CFDataGetLength': (n, [p]),
            'CFDataGetBytePtr': (p, [p]),
            'CFURLCreateFromFileSystemRepresentation': (p, [p, C.c_char_p, n, b]),
            'CFURLGetFileSystemRepresentation': (b, [p, b, p, n]),
            'CFURLCreateBookmarkData': (p, [p, p, C.c_ulong, p, p, C.POINTER(p)]),
            'CFURLCreateByResolvingBookmarkData': (p, [p, p, C.c_ulong, p, p, C.POINTER(b), C.POINTER(p)]),
            'CFURLStartAccessingSecurityScopedResource': (b, [p]),
            'CFURLStopAccessingSecurityScopedResource': (None, [p]),
        }
        for name, (result, args) in signatures.items():
            fn = getattr(self.cf, name)
            fn.restype, fn.argtypes = result, args

    def release(self, obj):
        if obj:
            self.cf.CFRelease(obj)

    def path(self, url):
        buffer = C.create_string_buffer(32768)
        if not self.cf.CFURLGetFileSystemRepresentation(url, True, buffer, len(buffer)):
            raise AccessRequired()
        return normalized(os.fsdecode(buffer.value))

    def bookmark(self, url):
        error = C.c_void_p()
        # kCFURLBookmarkCreationWithSecurityScope | ...AllowOnlyReadAccess
        data = self.cf.CFURLCreateBookmarkData(None, url, (1 << 11) | (1 << 12), None, None, C.byref(error))
        try:
            if not data:
                raise AccessRequired()
            return C.string_at(self.cf.CFDataGetBytePtr(data), self.cf.CFDataGetLength(data))
        finally:
            self.release(error.value)
            self.release(data)

    def restore(self, bookmark, root):
        data = self.cf.CFDataCreate(None, bookmark, len(bookmark))
        error, stale = C.c_void_p(), C.c_bool()
        # WithoutUI | WithoutMounting | WithSecurityScope
        url = self.cf.CFURLCreateByResolvingBookmarkData(None, data, (1 << 8) | (1 << 9) | (1 << 10), None, None, C.byref(stale), C.byref(error))
        try:
            if not url or stale.value or self.path(url) != root:
                raise AccessRequired()
            if not self.cf.CFURLStartAccessingSecurityScopedResource(url):
                raise AccessRequired()
            return url
        except BaseException:
            self.release(url)
            raise
        finally:
            self.release(error.value)
            self.release(data)

    def close(self, url):
        self.cf.CFURLStopAccessingSecurityScopedResource(url)
        self.release(url)

    def request(self, root):
        # AppKit runs on the reader's main thread, only after an admitted user action.
        C.CDLL('/System/Library/Frameworks/AppKit.framework/AppKit')
        objc = C.CDLL('/usr/lib/libobjc.A.dylib')
        objc.objc_getClass.restype = C.c_void_p
        objc.objc_getClass.argtypes = [C.c_char_p]
        objc.sel_registerName.restype = C.c_void_p
        objc.sel_registerName.argtypes = [C.c_char_p]
        def send(receiver, selector, result=C.c_void_p, args=(), types=()):
            fn = C.CFUNCTYPE(result, C.c_void_p, C.c_void_p, *types)(('objc_msgSend', objc))
            return fn(receiver, objc.sel_registerName(selector.encode()), *args)
        def cls(name):
            return objc.objc_getClass(name.encode())
        def text(value):
            return send(cls('NSString'), 'stringWithUTF8String:', args=(value.encode(),), types=(C.c_char_p,))
        pool = send(cls('NSAutoreleasePool'), 'new')
        try:
            app = send(cls('NSApplication'), 'sharedApplication')
            send(app, 'setActivationPolicy:', C.c_bool, (1,), (C.c_long,))  # accessory; no extra Dock app
            send(app, 'activateIgnoringOtherApps:', None, (True,), (C.c_bool,))
            panel = send(cls('NSOpenPanel'), 'openPanel')
            for selector, value in [('setCanChooseDirectories:', True), ('setCanChooseFiles:', False),
                                    ('setAllowsMultipleSelection:', False), ('setCanCreateDirectories:', False),
                                    ('setShowsHiddenFiles:', True)]:
                send(panel, selector, None, (value,), (C.c_bool,))
            send(panel, 'setMessage:', None, (text('允许 Worka 只读访问当前微信账号的数据目录。取消后保留缓存，不在启动时再次询问。'),), (C.c_void_p,))
            send(panel, 'setPrompt:', None, (text('允许读取此目录'),), (C.c_void_p,))
            path = os.fsencode(root)
            url = self.cf.CFURLCreateFromFileSystemRepresentation(None, path, len(path), True)
            try:
                send(panel, 'setDirectoryURL:', None, (url,), (C.c_void_p,))
                if send(panel, 'runModal', C.c_long) != 1:
                    raise AccessCancelled()
                selected = send(panel, 'URL')
                # A parent, another account, or a home-wide grant is not accepted.
                if not selected or self.path(selected) != root:
                    raise AccessRequired()
                return self.bookmark(selected)
            finally:
                self.release(url)
        finally:
            send(pool, 'drain', None)


class DirectoryAccess:
    def __init__(self, record, native=None):
        self.record = Path(record)
        self.native = native
        self.url = None
        self.identity = None
        self.blocked = False

    def _native(self):
        if self.native is None:
            self.native = MacDirectoryGrant()
        return self.native

    def _load(self):
        # Only a bounded, provider-owned regular file. Never follow a foreign link.
        fd = os.open(self.record, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
        with os.fdopen(fd, 'rb') as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 128 * 1024:
                raise AccessRequired()
            return json.load(file)

    def _save(self, identity, bookmark):
        self.record.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix='.app-data-', dir=self.record.parent)
        try:
            with os.fdopen(fd, 'w') as file:
                json.dump({'identity': identity, 'bookmark': base64.b64encode(bookmark).decode('ascii')}, file)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, self.record)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def acquire(self, identity, root):
        root = normalized(root)
        if self.url and self.identity == (identity, root):
            return
        self.close()
        if self.blocked:
            raise AccessRequired()
        try:
            saved = self._load()
            if not isinstance(saved, dict) or saved.get('identity') != identity:
                raise AccessRequired()
            bookmark = base64.b64decode(saved['bookmark'], validate=True)
            self.url = self._native().restore(bookmark, root)
            self.identity = (identity, root)
        except (OSError, ValueError, KeyError, TypeError, AccessRequired) as error:
            self.blocked = True
            raise AccessRequired() from error

    def request(self, identity, root):
        root = normalized(root)
        try:
            self.acquire(identity, root)
            return
        except AccessRequired:
            pass
        self.invalidate()
        try:
            bookmark = self._native().request(root)
            url = self._native().restore(bookmark, root)
        except (OSError, ValueError) as error:
            raise AccessRequired() from error
        try:
            self._save(identity, bookmark)
        except BaseException:
            self._native().close(url)
            raise
        self.url, self.identity, self.blocked = url, (identity, root), False

    def invalidate(self):
        self.close()
        self.blocked = True
        # Do not let a revoked grant be retried after a process/application restart.
        try:
            self.record.unlink()
        except FileNotFoundError:
            pass

    def close(self):
        if self.url:
            self._native().close(self.url)
        self.url, self.identity = None, None
