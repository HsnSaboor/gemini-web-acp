#define _GNU_SOURCE

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define SHIM_BUF_SIZE (64 * 1024)
#define CONNECT_TIMEOUT_MS 500
#define SIGNAL_DRAIN_TIMEOUT_MS 2000

static volatile sig_atomic_t g_got_signal = 0;

static void handle_term_signal(int sig) {
    (void)sig;
    g_got_signal = 1;
}

/* Close all inherited leaked FDs >= 3 (e.g. Electron/T3 Code pipes/sockets). */
static void close_leaked_fds(void) {
#if defined(__linux__) && defined(SYS_close_range)
    if (syscall(SYS_close_range, 3U, ~0U, 0U) == 0) {
        return;
    }
#endif
    long max_fd = sysconf(_SC_OPEN_MAX);
    if (max_fd < 0 || max_fd > 65536L) {
        struct rlimit rl;
        if (getrlimit(RLIMIT_NOFILE, &rl) == 0 &&
            rl.rlim_cur != RLIM_INFINITY &&
            rl.rlim_cur <= 65536UL) {
            max_fd = (long)rl.rlim_cur;
        } else {
            max_fd = 4096L;
        }
    }
    for (int fd = 3; fd < (int)max_fd; fd++) {
        (void)close(fd);
    }
}

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static void trim_ascii(const char *s, const char **start_out, size_t *len_out) {
    if (!s) {
        *start_out = NULL;
        *len_out = 0;
        return;
    }
    while (*s && isspace((unsigned char)*s)) {
        s++;
    }
    size_t len = strlen(s);
    while (len > 0 && isspace((unsigned char)s[len - 1])) {
        len--;
    }
    *start_out = s;
    *len_out = len;
}

static bool env_is_nonempty(const char *name) {
    const char *start = NULL;
    size_t len = 0;
    trim_ascii(getenv(name), &start, &len);
    return len > 0;
}

static bool env_is_truthy(const char *name) {
    const char *start = NULL;
    size_t len = 0;
    trim_ascii(getenv(name), &start, &len);
    if (len == 0) {
        return false;
    }
    if (len == 1 && start[0] == '0') {
        return false;
    }
    if (len == 5 &&
        (start[0] == 'f' || start[0] == 'F') &&
        (start[1] == 'a' || start[1] == 'A') &&
        (start[2] == 'l' || start[2] == 'L') &&
        (start[3] == 's' || start[3] == 'S') &&
        (start[4] == 'e' || start[4] == 'E')) {
        return false;
    }
    return true;
}

static bool env_equals(const char *name, const char *expected) {
    const char *val = getenv(name);
    return val != NULL && strcmp(val, expected) == 0;
}

static bool is_acp_invocation(int argc, char **argv) {
    if (argc <= 1) {
        return true;
    }
    const char *cmd = argv[1];
    if (strcmp(cmd, "--acp") != 0 &&
        strcmp(cmd, "acp") != 0 &&
        strcmp(cmd, "--experimental-acp") != 0) {
        return false;
    }
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--standalone") == 0) {
            return false;
        }
    }
    return true;
}

static bool should_use_acp_shim(int argc, char **argv) {
    if (!is_acp_invocation(argc, argv)) {
        return false;
    }
    if (env_equals("GEMINI_ACP_STANDALONE", "1") || env_is_truthy("GEMINI_ACP_NO_MUX")) {
        return false;
    }

    static const char *const OVERRIDE_KEYS[] = {
        /* Matches STANDALONE_OVERRIDE_ENV_KEYS in src/acp/shim.ts */
        "GEMINI_WEB_ACP_CONFIG",
        "GEMINI_WEB_ACP_PORT",
        "GEMINI_WEB_ACP_DB_PATH",
        "GEMINI_WEB_ACP_ACCOUNTS",
        /* Additional standalone/mock/hub override guards */
        "GEMINI_ACP_MOCK_MODE",
        "GEMINI_ACP_MOCK_SERVER_URL",
        "GEMINI_ACP_CDP_PORT",
        "GEMINI_ACP_MOCK_DELAY_MS",
        "GEMINI_ACP_AUTH_PROFILE",
        "GEMINI_ACP_HUB_URL",
        "GEMINI_ACP_HUB_SECRET",
    };
    const size_t n_overrides = sizeof(OVERRIDE_KEYS) / sizeof(OVERRIDE_KEYS[0]);
    for (size_t i = 0; i < n_overrides; i++) {
        if (env_is_nonempty(OVERRIDE_KEYS[i])) {
            return false;
        }
    }

    /* Matches src/acp/shim.ts: disable default socket under test env unless explicit path is set. */
    if ((env_equals("NODE_ENV", "test") || env_equals("BUN_ENV", "test")) &&
        !env_is_nonempty("GEMINI_ACP_SOCKET_PATH")) {
        return false;
    }

    return true;
}

static const char *get_home_dir(void) {
    const char *home = getenv("HOME");
    if (home && home[0] != '\0') {
        return home;
    }
    struct passwd *pw = getpwuid(getuid());
    if (pw && pw->pw_dir && pw->pw_dir[0] != '\0') {
        return pw->pw_dir;
    }
    return NULL;
}

/* Matches resolveAcpSocketPath in src/acp/shim.ts, guarded against sun_path overflow. */
static bool resolve_socket_path(char *out, size_t out_cap) {
    const char *raw = NULL;
    size_t raw_len = 0;
    trim_ascii(getenv("GEMINI_ACP_SOCKET_PATH"), &raw, &raw_len);

    if (raw_len > 0) {
        if (raw_len == 1 && raw[0] == '~') {
            const char *home = get_home_dir();
            if (!home) return false;
            int n = snprintf(out, out_cap, "%s", home);
            return n > 0 && (size_t)n < out_cap;
        }
        if (raw_len >= 2 && raw[0] == '~' && raw[1] == '/') {
            const char *home = get_home_dir();
            if (!home) return false;
            if (raw_len - 2 >= out_cap) {
                return false;
            }
            size_t home_len = strlen(home);
            const char *sep = (home_len > 0 && home[home_len - 1] == '/') ? "" : "/";
            int n = snprintf(out, out_cap, "%s%s%.*s", home, sep, (int)(raw_len - 2), raw + 2);
            return n > 0 && (size_t)n < out_cap;
        }
        if (raw_len >= out_cap) {
            return false;
        }
        memcpy(out, raw, raw_len);
        out[raw_len] = '\0';
        return true;
    }

    const char *home = get_home_dir();
    if (!home) {
        return false;
    }
    size_t home_len = strlen(home);
    const char *sep = (home_len > 0 && home[home_len - 1] == '/') ? "" : "/";
    int n = snprintf(out, out_cap, "%s%s.local/share/gemini-web-acp/acp.sock", home, sep);
    return n > 0 && (size_t)n < out_cap;
}

static int connect_unix_timeout(const char *sock_path, int timeout_ms) {
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;

    size_t path_len = strlen(sock_path);
    if (path_len == 0 || path_len >= sizeof(addr.sun_path)) {
        return -1;
    }
    memcpy(addr.sun_path, sock_path, path_len + 1);

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -1;
    }

    int rc = connect(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr));
    if (rc == 0) {
        return fd;
    }
    if (errno != EINPROGRESS && errno != EAGAIN) {
        (void)close(fd);
        return -1;
    }

    int64_t deadline = monotonic_ms() + timeout_ms;
    for (;;) {
        int64_t rem = deadline - monotonic_ms();
        if (rem <= 0) {
            (void)close(fd);
            return -1;
        }
        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = POLLOUT;
        pfd.revents = 0;

        int pr = poll(&pfd, 1, (int)rem);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            (void)close(fd);
            return -1;
        }
        if (pr == 0) {
            (void)close(fd);
            return -1;
        }

        int so_err = 0;
        socklen_t err_len = sizeof(so_err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &err_len) != 0 || so_err != 0) {
            (void)close(fd);
            return -1;
        }
        return fd;
    }
}

struct dyn_buf {
    char *data;
    size_t len;
    size_t cap;
};

static bool dbuf_reserve(struct dyn_buf *b, size_t extra) {
    if (extra > SIZE_MAX - b->len) {
        return false;
    }
    size_t need = b->len + extra;
    if (need <= b->cap) {
        return true;
    }
    size_t new_cap = b->cap ? b->cap : 512;
    while (new_cap < need) {
        if (new_cap > SIZE_MAX / 2) {
            new_cap = need;
            break;
        }
        new_cap *= 2;
    }
    char *p = realloc(b->data, new_cap);
    if (!p) {
        return false;
    }
    b->data = p;
    b->cap = new_cap;
    return true;
}

static bool dbuf_append(struct dyn_buf *b, const char *s, size_t n) {
    if (!dbuf_reserve(b, n)) {
        return false;
    }
    memcpy(b->data + b->len, s, n);
    b->len += n;
    return true;
}

static bool dbuf_append_cstr(struct dyn_buf *b, const char *s) {
    return dbuf_append(b, s, strlen(s));
}

static bool dbuf_append_json_string(struct dyn_buf *b, const char *s) {
    if (!dbuf_append(b, "\"", 1)) {
        return false;
    }
    for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; p++) {
        unsigned char c = *p;
        switch (c) {
            case '"':
                if (!dbuf_append(b, "\\\"", 2)) return false;
                break;
            case '\\':
                if (!dbuf_append(b, "\\\\", 2)) return false;
                break;
            case '\b':
                if (!dbuf_append(b, "\\b", 2)) return false;
                break;
            case '\f':
                if (!dbuf_append(b, "\\f", 2)) return false;
                break;
            case '\n':
                if (!dbuf_append(b, "\\n", 2)) return false;
                break;
            case '\r':
                if (!dbuf_append(b, "\\r", 2)) return false;
                break;
            case '\t':
                if (!dbuf_append(b, "\\t", 2)) return false;
                break;
            default:
                if (c < 0x20) {
                    char esc[7];
                    int n = snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
                    if (n != 6 || !dbuf_append(b, esc, 6)) return false;
                } else {
                    char ch = (char)c;
                    if (!dbuf_append(b, &ch, 1)) return false;
                }
                break;
        }
    }
    return dbuf_append(b, "\"", 1);
}

/* Matches MUX_ENV_KEYS and handshake format in src/acp/shim.ts. */
static char *build_hello_frame(size_t *len_out) {
    static const char *const MUX_ENV_KEYS[] = {
        "T3CODE_THREAD_ID",
        "T3_ACP_MCP_ENDPOINT",
        "T3_ACP_MCP_AUTHORIZATION",
        "GEMINI_ACP_DELEGATION_DEPTH",
        "GEMINI_ACP_PERMISSION_MODE",
    };
    const size_t n_keys = sizeof(MUX_ENV_KEYS) / sizeof(MUX_ENV_KEYS[0]);

    struct dyn_buf b = {0};
    if (!dbuf_append_cstr(&b, "{\"__gemini_acp_mux_hello\":1,\"env\":{")) {
        free(b.data);
        return NULL;
    }

    bool first = true;
    for (size_t i = 0; i < n_keys; i++) {
        const char *val = getenv(MUX_ENV_KEYS[i]);
        if (val == NULL) {
            continue;
        }
        if (!first && !dbuf_append(&b, ",", 1)) {
            free(b.data);
            return NULL;
        }
        first = false;
        if (!dbuf_append_json_string(&b, MUX_ENV_KEYS[i]) ||
            !dbuf_append(&b, ":", 1) ||
            !dbuf_append_json_string(&b, val)) {
            free(b.data);
            return NULL;
        }
    }

    if (!dbuf_append_cstr(&b, "}}\n")) {
        free(b.data);
        return NULL;
    }

    *len_out = b.len;
    return b.data;
}

static int set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0 && !(flags & O_NONBLOCK)) {
        (void)fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
    return flags;
}

static void restore_fd_flags(int fd, int orig_flags) {
    if (orig_flags >= 0) {
        (void)fcntl(fd, F_SETFL, orig_flags);
    }
}

static void compact_buf(uint8_t *buf, size_t *head, size_t *tail) {
    if (*head == *tail) {
        *head = 0;
        *tail = 0;
    } else if (*head > 0 && *tail == SHIM_BUF_SIZE) {
        size_t rem = *tail - *head;
        memmove(buf, buf + *head, rem);
        *head = 0;
        *tail = rem;
    }
}

static int run_relay(int sock_fd) {
    size_t hello_len = 0;
    char *hello_buf = build_hello_frame(&hello_len);
    if (!hello_buf) {
        (void)close(sock_fd);
        return 1;
    }
    size_t hello_off = 0;

    int stdin_orig_flags = set_nonblocking(STDIN_FILENO);
    int stdout_orig_flags = set_nonblocking(STDOUT_FILENO);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_term_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0; /* Do not set SA_RESTART so poll() wakes on signal. */
    (void)sigaction(SIGINT, &sa, NULL);
    (void)sigaction(SIGTERM, &sa, NULL);

    static uint8_t c2s_buf[SHIM_BUF_SIZE];
    static uint8_t s2c_buf[SHIM_BUF_SIZE];
    size_t c2s_head = 0, c2s_tail = 0;
    size_t s2c_head = 0, s2c_tail = 0;

    bool stdin_eof = false;
    bool sock_wr_closed = false;
    bool sock_eof = false;
    bool stdout_broken = false;
    bool signal_draining = false;
    int64_t signal_deadline = 0;

    for (;;) {
        if (g_got_signal && !signal_draining) {
            signal_draining = true;
            signal_deadline = monotonic_ms() + SIGNAL_DRAIN_TIMEOUT_MS;
            stdin_eof = true;
            if (!sock_wr_closed) {
                hello_off = hello_len;
                c2s_head = 0;
                c2s_tail = 0;
                (void)shutdown(sock_fd, SHUT_WR);
                sock_wr_closed = true;
            }
        }

        if (stdin_eof && !sock_wr_closed && hello_off == hello_len && c2s_head == c2s_tail) {
            (void)shutdown(sock_fd, SHUT_WR);
            sock_wr_closed = true;
        }

        if (stdout_broken) {
            break;
        }
        if (sock_eof && s2c_head == s2c_tail) {
            break;
        }

        int poll_timeout = -1;
        if (signal_draining) {
            int64_t rem = signal_deadline - monotonic_ms();
            if (rem <= 0) {
                break;
            }
            poll_timeout = (int)rem;
        }

        compact_buf(c2s_buf, &c2s_head, &c2s_tail);
        compact_buf(s2c_buf, &s2c_head, &s2c_tail);

        struct pollfd pfds[3];
        /* 0: STDIN */
        if (!stdin_eof && c2s_tail < SHIM_BUF_SIZE) {
            pfds[0].fd = STDIN_FILENO;
            pfds[0].events = POLLIN;
        } else {
            pfds[0].fd = -1;
            pfds[0].events = 0;
        }
        pfds[0].revents = 0;

        /* 1: sock_fd */
        short sock_events = 0;
        if (!sock_eof && s2c_tail < SHIM_BUF_SIZE) {
            sock_events |= POLLIN;
        }
        if (!sock_wr_closed && (hello_off < hello_len || c2s_head < c2s_tail)) {
            sock_events |= POLLOUT;
        }
        pfds[1].fd = sock_events ? sock_fd : -1;
        pfds[1].events = sock_events;
        pfds[1].revents = 0;

        /* 2: STDOUT */
        if (!stdout_broken && s2c_head < s2c_tail) {
            pfds[2].fd = STDOUT_FILENO;
            pfds[2].events = POLLOUT;
        } else if (!stdout_broken) {
            /* Watch for broken pipe even when idle. */
            pfds[2].fd = STDOUT_FILENO;
            pfds[2].events = 0;
        } else {
            pfds[2].fd = -1;
            pfds[2].events = 0;
        }
        pfds[2].revents = 0;

        int pr = poll(pfds, 3, poll_timeout);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }
        if (pr == 0) {
            if (signal_draining) {
                break;
            }
            continue;
        }

        /* Read from STDIN -> c2s_buf */
        if (pfds[0].fd >= 0 && pfds[0].revents != 0) {
            if (pfds[0].revents & POLLNVAL) {
                stdin_eof = true;
            } else if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
                for (;;) {
                    size_t avail = SHIM_BUF_SIZE - c2s_tail;
                    if (avail == 0) {
                        break;
                    }
                    ssize_t n = read(STDIN_FILENO, c2s_buf + c2s_tail, avail);
                    if (n > 0) {
                        c2s_tail += (size_t)n;
                    } else if (n == 0) {
                        stdin_eof = true;
                        break;
                    } else {
                        if (errno == EINTR) {
                            continue;
                        }
                        if (errno == EAGAIN || errno == EWOULDBLOCK) {
                            break;
                        }
                        stdin_eof = true;
                        break;
                    }
                }
            }
        }

        if (pfds[1].fd >= 0 && (pfds[1].revents & POLLNVAL)) {
            sock_eof = true;
            sock_wr_closed = true;
        }

        /* Write hello_buf / c2s_buf -> sock_fd */
        if (!sock_wr_closed && pfds[1].fd >= 0 && (pfds[1].revents & (POLLOUT | POLLERR | POLLHUP))) {
            while (!sock_wr_closed && hello_off < hello_len) {
                ssize_t n = write(sock_fd, hello_buf + hello_off, hello_len - hello_off);
                if (n > 0) {
                    hello_off += (size_t)n;
                } else if (n < 0) {
                    if (errno == EINTR) {
                        continue;
                    }
                    if (errno == EAGAIN || errno == EWOULDBLOCK) {
                        break;
                    }
                    sock_wr_closed = true;
                    hello_off = hello_len;
                    c2s_head = 0;
                    c2s_tail = 0;
                    break;
                }
            }
            while (!sock_wr_closed && hello_off == hello_len && c2s_head < c2s_tail) {
                ssize_t n = write(sock_fd, c2s_buf + c2s_head, c2s_tail - c2s_head);
                if (n > 0) {
                    c2s_head += (size_t)n;
                } else if (n < 0) {
                    if (errno == EINTR) {
                        continue;
                    }
                    if (errno == EAGAIN || errno == EWOULDBLOCK) {
                        break;
                    }
                    sock_wr_closed = true;
                    c2s_head = 0;
                    c2s_tail = 0;
                    break;
                }
            }
        }

        /* Read from sock_fd -> s2c_buf */
        if (!sock_eof && pfds[1].fd >= 0 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
            for (;;) {
                size_t avail = SHIM_BUF_SIZE - s2c_tail;
                if (avail == 0) {
                    break;
                }
                ssize_t n = read(sock_fd, s2c_buf + s2c_tail, avail);
                if (n > 0) {
                    s2c_tail += (size_t)n;
                } else if (n == 0) {
                    sock_eof = true;
                    break;
                } else {
                    if (errno == EINTR) {
                        continue;
                    }
                    if (errno == EAGAIN || errno == EWOULDBLOCK) {
                        break;
                    }
                    sock_eof = true;
                    break;
                }
            }
        }

        /* Write s2c_buf -> STDOUT */
        if (pfds[2].fd >= 0 && (pfds[2].revents & (POLLERR | POLLHUP | POLLNVAL))) {
            stdout_broken = true;
        } else if (!stdout_broken && s2c_head < s2c_tail && (pfds[2].revents & POLLOUT)) {
            while (s2c_head < s2c_tail) {
                ssize_t n = write(STDOUT_FILENO, s2c_buf + s2c_head, s2c_tail - s2c_head);
                if (n > 0) {
                    s2c_head += (size_t)n;
                } else if (n < 0) {
                    if (errno == EINTR) {
                        continue;
                    }
                    if (errno == EAGAIN || errno == EWOULDBLOCK) {
                        break;
                    }
                    stdout_broken = true;
                    break;
                }
            }
        }
    }

    restore_fd_flags(STDIN_FILENO, stdin_orig_flags);
    restore_fd_flags(STDOUT_FILENO, stdout_orig_flags);
    free(hello_buf);
    (void)close(sock_fd);
    return 0;
}

static bool resolve_bun_binary(char *out, size_t out_cap) {
    const char *env_bin = getenv("GEMINI_ACP_BUN_BIN");
    if (env_bin && env_bin[0] != '\0') {
        int n = snprintf(out, out_cap, "%s", env_bin);
        return n > 0 && (size_t)n < out_cap;
    }

    char self_path[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", self_path, sizeof(self_path) - 1);
    if (n <= 0 || (size_t)n >= sizeof(self_path)) {
        return false;
    }
    self_path[n] = '\0';

    char *slash = strrchr(self_path, '/');
    if (!slash) {
        return false;
    }
    if (slash == self_path) {
        self_path[1] = '\0';
    } else {
        *slash = '\0';
    }

    int len = snprintf(out, out_cap, "%s/../libexec/gemini-web-acp-bun", self_path);
    if (len > 0 && (size_t)len < out_cap && access(out, X_OK) == 0) {
        return true;
    }

    len = snprintf(out, out_cap, "%s/gemini-web-acp-bun", self_path);
    if (len > 0 && (size_t)len < out_cap && access(out, X_OK) == 0) {
        return true;
    }

    return false;
}

static int exec_bun_fallback(char **argv) {
    char bun_bin[PATH_MAX];
    if (!resolve_bun_binary(bun_bin, sizeof(bun_bin))) {
        fprintf(stderr,
                "gemini-web-acp: failed to locate fallback Bun binary "
                "(checked $GEMINI_ACP_BUN_BIN, <dir>/../libexec/gemini-web-acp-bun, "
                "and <dir>/gemini-web-acp-bun)\n");
        return 127;
    }

    /* Restore default SIGPIPE before handing off to the Bun binary or wrapper script. */
    (void)signal(SIGPIPE, SIG_DFL);
    (void)execv(bun_bin, argv);
    fprintf(stderr, "gemini-web-acp: execv(%s) failed: %s\n", bun_bin, strerror(errno));
    return 127;
}

int main(int argc, char **argv) {
    close_leaked_fds();
    (void)signal(SIGPIPE, SIG_IGN);

    if (should_use_acp_shim(argc, argv)) {
        struct sockaddr_un dummy;
        char sock_path[sizeof(dummy.sun_path)];
        if (resolve_socket_path(sock_path, sizeof(sock_path))) {
            int sock_fd = connect_unix_timeout(sock_path, CONNECT_TIMEOUT_MS);
            if (sock_fd >= 0) {
                return run_relay(sock_fd);
            }
        }
    }

    return exec_bun_fallback(argv);
}
