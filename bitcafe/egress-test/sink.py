"""Phone-home sink for the Plane spike: a DNS server that logs every name asked and answers it with
this container's own address, plus TCP listeners on common ports that log who connected and the
first bytes (an HTTP Host line or a TLS SNI). Nothing is forwarded anywhere."""
import socket
import struct
import sys
import threading
import time

ME = sys.argv[1]
LOG = open("/log/sink.log", "a", buffering=1)


def log(*a):
    LOG.write(time.strftime("%H:%M:%S ") + " ".join(map(str, a)) + "\n")


def qname(data, i=12):
    parts = []
    while data[i]:
        n = data[i]
        parts.append(data[i + 1:i + 1 + n].decode(errors="replace"))
        i += n + 1
    return ".".join(parts), i + 1


def dns():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("0.0.0.0", 53))
    while True:
        data, peer = s.recvfrom(2048)
        try:
            name, end = qname(data)
            qtype = struct.unpack(">H", data[end:end + 2])[0]
            log("DNS", peer[0], name, {1: "A", 28: "AAAA"}.get(qtype, qtype))
            head = data[:2] + b"\x81\x80" + data[4:6] + (b"\x00\x01" if qtype == 1 else b"\x00\x00") + b"\x00\x00\x00\x00"
            body = data[12:end + 4]
            if qtype == 1:
                body += b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\x3c\x00\x04" + socket.inet_aton(ME)
            s.sendto(head + body, peer)
        except Exception as e:  # a malformed query is logged, never fatal
            log("DNS-ERR", peer[0], e)


def sni(b):
    try:
        if b[0] != 0x16:
            return None
        i = 43
        i += 1 + b[i]
        i += 2 + struct.unpack(">H", b[i:i + 2])[0]
        i += 1 + b[i]
        end = i + 2 + struct.unpack(">H", b[i:i + 2])[0]
        i += 2
        while i < end:
            t, n = struct.unpack(">HH", b[i:i + 4])
            if t == 0:
                return b[i + 9:i + 4 + n].decode(errors="replace")
            i += 4 + n
    except Exception:
        return None


def serve(port):
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("0.0.0.0", port))
    s.listen(64)
    while True:
        c, peer = s.accept()
        c.settimeout(3)
        try:
            b = c.recv(4096)
        except Exception:
            b = b""
        host = sni(b) or next((ln.split(b":", 1)[1].strip().decode(errors="replace")
                               for ln in b.split(b"\r\n") if ln.lower().startswith(b"host:")), "")
        first = b.split(b"\r\n", 1)[0][:120] if b[:1] != b"\x16" else b"<tls>"
        log("TCP", peer[0], f"port={port}", f"host={host}", first)
        c.close()


for p in (80, 443, 4317, 4318, 8080, 8443):
    threading.Thread(target=serve, args=(p,), daemon=True).start()
log("sink up", ME)
dns()
