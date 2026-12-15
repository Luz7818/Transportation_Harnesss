"""本地账号与会话:replaycase/评测资产是项目核心资产,公网或多人使用时需要登录。

- 账号存储在 webapp/auth.json(首次启动自动创建,已被 .gitignore 排除):
  账密必须由部署者自己提供 —— 启动环境里设 ADMIN_PASSWORD(/ ADMIN_USER)即用之,
  且视为「已设置」(default_credentials=false);未提供时用 secrets 生成随机强口令
  并只在控制台打印一次,同时 default_credentials=true —— 在口令被改掉之前,
  app.py 的中间件只放行 /api/health 与 /api/auth/*(业务接口一律 403),
  「忘了改口令」不再可能静默存活;
- 已存在的 auth.json 若 default_credentials 仍为 true,重启时只要环境里提供了
  ADMIN_PASSWORD 就地完成轮换并翻转标记 —— 这是存量部署补改口令的通道,
  已在界面改过口令(default_credentials=false)时环境变量被忽略,绝不覆盖;
- 密码只存 PBKDF2-HMAC-SHA256(salt + 12 万次迭代),不落明文;历史遗留的
  单轮 SHA-256 哈希在登录校验通过后透明升级为 PBKDF2;
- 登录失败限流:同一用户名连续失败 5 次锁定 10 分钟,成功登录即清零,
  缓解公网口令暴力破解;
- 会话为 HMAC 签名令牌(载荷 = 用户名 + 过期时间,7 天有效),网页放 HttpOnly Cookie,
  小程序/脚本无法带 Cookie,故同一枚令牌也可以 `Authorization: Bearer <令牌>` 提交,
  签发与校验都走本模块的 make_token / parse_token,不存在第二套会话格式;
- 修改密码走 /api/auth/password,改完立即用新密码重签会话。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time

from harness.paths import PROJECT_ROOT

# 源码模式下与历史路径(webapp/auth.json)完全一致;exe 模式跟随 HARNESS_HOME 数据家目录
AUTH_FILE = PROJECT_ROOT / "webapp" / "auth.json"
SESSION_TTL = 7 * 24 * 3600
DEFAULT_USER = os.getenv("ADMIN_USER", "admin")

# 用户名会进入会话令牌载荷(「用户名.过期时间」再整体 base64),以「.」分隔过期时间;
# 白名单从源头保证载荷格式无歧义,含点号等字符的 ADMIN_USER 在创建账号时即拒绝
_USERNAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

# 初始口令字符集去掉易混字符(0/O、1/l/I),长度 20 → 约 116 bit 熵
_INITIAL_PASSWORD_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
INITIAL_PASSWORD_LENGTH = 20

PBKDF2_ITERATIONS = 120_000          # OWASP 推荐量级;单次校验约几十毫秒,登录场景可接受
ALGO_PBKDF2 = "pbkdf2_sha256"
ALGO_LEGACY = "sha256"               # v1.2 及之前的哈希算法,仅用于透明迁移
LOCKOUT_THRESHOLD = 5                # 连续失败次数达到阈值即锁定
LOCKOUT_SECONDS = 600                # 锁定时长(秒)

# 登录滑窗限流(IP / 用户名):窗口内达到上限即 429 + Retry-After
LOGIN_RATE_LIMIT = 20                 # 每个窗口允许的登录请求数
LOGIN_RATE_WINDOW = 60                # 窗口长度(秒)

# 登录限流状态:username -> {"fails": int, "locked_until": float};进程内即可,
# 多实例部署时在最外层网关限流
_login_guard: dict[str, dict] = {}
_guard_lock = threading.Lock()
_login_rate: dict[str, list[float]] = {}
_rate_lock = threading.Lock()


def _hash(salt: str, password: str, algo: str = ALGO_PBKDF2) -> str:
    if algo == ALGO_PBKDF2:
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                     salt.encode("utf-8"), PBKDF2_ITERATIONS)
        return f"{ALGO_PBKDF2}${PBKDF2_ITERATIONS}${digest.hex()}"
    return hashlib.sha256(f"{salt}:{password}".encode()).hexdigest()


def _verify_hash(user: dict, password: str) -> bool:
    stored = user["password_hash"]
    if stored.startswith(f"{ALGO_PBKDF2}$"):
        _, iterations, digest = stored.split("$", 2)
        candidate = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                        user["salt"].encode("utf-8"), int(iterations))
        return hmac.compare_digest(digest, candidate.hex())
    # 旧格式(单轮 SHA-256):校验通过后由调用方升级
    return hmac.compare_digest(stored, _hash(user["salt"], password, ALGO_LEGACY))


def _upgrade_hash(store: dict, user: dict, password: str) -> None:
    """把旧算法口令哈希就地升级为 PBKDF2 并持久化(登录成功时触发)。"""
    user["salt"] = secrets.token_hex(16)
    user["password_hash"] = _hash(user["salt"], password)
    _save(store)


def generate_initial_password() -> str:
    """随机强初始口令:仅在 auth.json 不存在且未提供 ADMIN_PASSWORD 时使用。"""
    return "".join(secrets.choice(_INITIAL_PASSWORD_ALPHABET)
                   for _ in range(INITIAL_PASSWORD_LENGTH))


def load_store() -> dict:
    store: dict
    if AUTH_FILE.exists():
        store = json.loads(AUTH_FILE.read_text(encoding="utf-8"))
    else:
        password = os.getenv("ADMIN_PASSWORD") or ""
        generated = not password            # 没给初始口令 → 随机生成,绝不落回任何公开默认值
        if generated:
            password = generate_initial_password()
        if not _USERNAME_RE.match(DEFAULT_USER):
            raise SystemExit("ADMIN_USER 仅允许字母/数字/下划线/连字符(1~32 位,不含点号)")
        salt = secrets.token_hex(16)
        store = {
            "secret": secrets.token_hex(32),
            # 部署者经 ADMIN_PASSWORD 提供的口令视为「已设置」(false);
            # 随机口令只打印这一次,不是"默认口令",但必须改掉才算收口(true)
            "default_credentials": generated,
            "users": [{"username": DEFAULT_USER, "salt": salt,
                       "password_hash": _hash(salt, password)}],
        }
        AUTH_FILE.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
        if generated:
            print(f"[auth] 已初始化账号 {DEFAULT_USER},随机生成的初始口令为 {password}"
                  f"(仅此一次打印;修改口令前业务接口保持 403)")
        else:
            print(f"[auth] 已初始化账号 {DEFAULT_USER} / "
                  f"口令来自环境变量 ADMIN_PASSWORD(default_credentials=false)")
    _rotate_default_password(store)
    return store


def _rotate_default_password(store: dict) -> None:
    """存量部署的口令轮换通道:auth.json 已存在且 default_credentials 仍为 true 时,
    环境变量 ADMIN_PASSWORD 一经提供就地设置新口令并翻转标记。

    只在 default_credentials=true 时生效 —— 界面改过口令(false)后环境变量被忽略,
    避免每次重启都把口令重置回环境变量值。
    """
    password = os.getenv("ADMIN_PASSWORD") or ""
    if not password or not store.get("default_credentials"):
        return
    if not (8 <= len(password) <= 64):
        raise SystemExit("ADMIN_PASSWORD 长度需在 8~64 位之间(部署者提供的口令必须足够强)")
    user = next((u for u in store["users"] if u["username"] == DEFAULT_USER), None)
    if user is None:
        return
    user["salt"] = secrets.token_hex(16)
    user["password_hash"] = _hash(user["salt"], password)
    store["default_credentials"] = False
    _save(store)
    print("[auth] 检测到默认口令未修改,已用环境变量 ADMIN_PASSWORD 完成轮换"
          "(default_credentials -> false)")


def login_locked(username: str) -> int:
    """该用户名剩余锁定秒数;0 表示未锁定。"""
    with _guard_lock:
        state = _login_guard.get(username)
        if not state:
            return 0
        remain = state["locked_until"] - time.time()
        return max(0, int(remain))


def record_login_failure(username: str) -> None:
    with _guard_lock:
        state = _login_guard.setdefault(username, {"fails": 0, "locked_until": 0.0})
        state["fails"] += 1
        if state["fails"] >= LOCKOUT_THRESHOLD:
            state["locked_until"] = time.time() + LOCKOUT_SECONDS
            state["fails"] = 0


def record_login_success(username: str) -> None:
    with _guard_lock:
        _login_guard.pop(username, None)


def check_login_rate(key: str) -> int:
    """滑动窗限流:允许则记录一次返回 0;超限返回建议的 Retry-After 秒数。"""
    now = time.time()
    with _rate_lock:
        stamps = [t for t in _login_rate.get(key, []) if now - t < LOGIN_RATE_WINDOW]
        if len(stamps) >= LOGIN_RATE_LIMIT:
            _login_rate[key] = stamps
            return max(1, int(LOGIN_RATE_WINDOW - (now - stamps[0])) + 1)
        stamps.append(now)
        _login_rate[key] = stamps
    return 0


def verify_password(store: dict, username: str, password: str) -> bool:
    if login_locked(username):
        return False
    for user in store["users"]:
        # 统一 bytes 比较:非 ASCII 用户名不得触发 compare_digest 的 TypeError
        if hmac.compare_digest(user["username"].encode("utf-8"),
                               str(username).encode("utf-8")):
            if _verify_hash(user, password):
                record_login_success(username)
                if not user["password_hash"].startswith(f"{ALGO_PBKDF2}$"):
                    _upgrade_hash(store, user, password)  # 旧哈希透明升级
                return True
            record_login_failure(username)
            return False
    # 用户名不存在时也消耗一次虚拟校验,避免通过响应时间探测用户名;
    # 同样计入锁定表,避免未知用户名绕过锁定无限放大 PBKDF2 CPU
    hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), b"timing", PBKDF2_ITERATIONS)
    record_login_failure(username)
    return False


def change_password(store: dict, username: str, old: str, new: str) -> bool:
    if not verify_password(store, username, old):
        return False
    if not (8 <= len(new) <= 64):  # 与 ADMIN_PASSWORD 的部署下限一致,界面改密不开弱口令口子
        raise ValueError("新密码长度需在 8~64 位之间")
    for user in store["users"]:
        if user["username"] == username:
            user["salt"] = secrets.token_hex(16)
            user["password_hash"] = _hash(user["salt"], new)
            user["session_epoch"] = int(user.get("session_epoch", 0)) + 1  # 吊销旧会话
    if username == DEFAULT_USER:  # 默认账号改密后,登录页不再提示初始口令
        store["default_credentials"] = False
    _save(store)
    return True


def revoke_sessions(store: dict, username: str) -> bool:
    """递增用户 session_epoch,使该用户已签发的全部会话令牌立即失效。"""
    for user in store["users"]:
        if user["username"] == username:
            user["session_epoch"] = int(user.get("session_epoch", 0)) + 1
            _save(store)
            return True
    return False


def _save(store: dict) -> None:
    tmp = AUTH_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, AUTH_FILE)


def _user_epoch(store: dict, username: str) -> int | None:
    for user in store.get("users", []):
        if user.get("username") == username:
            return int(user.get("session_epoch", 0))
    return None


def make_token(store: dict, username: str) -> str:
    epoch = _user_epoch(store, username)
    payload = f"{username}.{int(time.time()) + SESSION_TTL}.{0 if epoch is None else epoch}"
    raw = payload.encode("utf-8")
    sig = hmac.new(store["secret"].encode("utf-8"), raw, hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(raw).decode("ascii") + "." + sig


def token_expires_at(token: str) -> int | None:
    """会话令牌载荷里的过期时间(unix 秒);解析失败返回 None。

    只用于登录响应里告知客户端"这枚令牌何时失效",不做任何鉴权判定 ——
    鉴权一律走 parse_token 的签名 + 有效期校验。
    """
    try:
        raw = base64.urlsafe_b64decode(token.rsplit(".", 1)[0].encode("ascii"))
        parts = raw.decode("utf-8").split(".")
        return int(parts[1]) if len(parts) >= 2 else None
    except Exception:
        return None


def parse_token(store: dict, token: str) -> str | None:
    try:
        b64, sig = token.rsplit(".", 1)
        raw = base64.urlsafe_b64decode(b64.encode("ascii"))
        expect = hmac.new(store["secret"].encode("utf-8"), raw, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expect):
            return None
        parts = raw.decode("utf-8").split(".")
        if len(parts) == 2:            # 旧格式令牌(无 epoch):按 epoch 0 兼容,改密/登出后失效
            username, expiry, token_epoch = parts[0], parts[1], 0
        elif len(parts) == 3:
            username, expiry, epoch_str = parts
            token_epoch = int(epoch_str)
        else:
            return None
        if int(expiry) < int(time.time()):
            return None
        current_epoch = _user_epoch(store, username)
        if current_epoch is None or token_epoch != current_epoch:
            return None
        return username
    except Exception:
        return None
