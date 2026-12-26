/* mock-core.mjs as a static ELF, so that the suite runs it in the real sandbox. The operations are the same. */
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* volatile: the suite replaces these marks in the file. */
static const volatile char VERSION[] = "VERSION1";
static const volatile char HEADER[] = "HEADER14";
#define MAX (8u * 1024 * 1024)
extern char **environ;
static unsigned char body[MAX + 64], out[MAX + 64];

/* The input may end only before a frame: `clean` is the exit code when it ends before the first byte. */
static void in(void *to, size_t size, int clean) {
  for (size_t at = 0; at < size;) {
    ssize_t got = read(0, (char *)to + at, size - at);
    if (got <= 0) _exit(at == 0 ? clean : 1);
    at += got;
  }
}
static void put(const void *from, size_t size) {
  for (size_t at = 0; at < size;) {
    ssize_t sent = write(1, (const char *)from + at, size - at);
    if (sent <= 0) _exit(1);
    at += sent;
  }
}
static unsigned char can_open(const char *path, int flags) { return open(path, flags) >= 0; }

int main(void) {
  const uint32_t rest = HEADER[7] == '4' ? 10 : 9; /* the header after the length */
  uint64_t count = 0, request;
  for (;;) {
    uint32_t size, ms;
    in(&size, 4, 0);
    if (size < rest || size > MAX) _exit(2);
    in(body, size, 1);
    unsigned char *payload = body + rest, *data = out + 4 + rest;
    uint32_t length = size - rest, extra = 0;
    memcpy(out + 4, body, rest);
    memcpy(data, payload, length);
    count++;
    switch (body[rest - 1]) {
      case 0: break;
      case 1: memcpy(&ms, payload, 4); usleep(ms * 1000); break;
      case 2: kill(getpid(), SIGKILL); sleep(1); break;
      case 3: length = 8; memcpy(data, &count, 8); break;
      case 4: length = 8; for (int i = 0; i < 8; i++) data[i] = VERSION[i]; break;
      case 5: memcpy(&request, body, 8); request++; memcpy(out + 4, &request, 8); break;
      case 6: out[4 + rest - 1] = 99; break;
      case 7: size = MAX + 1; memcpy(out, &size, 4); put(out, 4 + rest); sleep(5); _exit(1);
      case 8: size = 3; memcpy(out, &size, 4); put(out, 7); sleep(5); _exit(1);
      case 9: size = rest + 100; memcpy(out, &size, 4); put(out, 4 + rest); _exit(0);
      case 10: extra = 4; memcpy(data + length, "XXXX", 4); break;
      case 12: {
        unsigned char vars = 0;
        while (environ[vars]) vars++;
        length = 3; data[0] = vars; data[1] = can_open("/etc/passwd", O_RDONLY); data[2] = can_open("/app/core", O_RDWR);
        break;
      }
      case 13: break;
      case 14: { /* no reply: the input goes on with the payload and ends there */
        int ends[2];
        if (pipe(ends) || write(ends[1], payload, length) != (ssize_t)length || dup2(ends[0], 0)) _exit(3);
        close(ends[0]);
        close(ends[1]);
        continue;
      }
      default: _exit(2);
    }
    size = rest + length;
    memcpy(out, &size, 4);
    put(out, 4 + size + extra);
    if (body[rest - 1] == 13) { usleep(50000); put("XXXX", 4); }
  }
}
