"""只驱动合成验收用的本机终端。产品代码不提供跳过人工确认的参数。"""
import os
import json
import subprocess
import sys
import time

answer, *command = sys.argv[1:]
steps = json.loads(answer) if answer.startswith("[") else [["输入 IMPORT", answer]]
seen = ""
cursor = 0


def answer_prompt(write):
    global cursor
    if steps:
        marker, reply = steps[0]
        at = seen.find(marker, cursor)
        if at >= 0:
            cursor = at + len(marker)
            steps.pop(0)
            write(reply)


if os.name == "nt":
    from winpty import PtyProcess

    child = PtyProcess.spawn(command, dimensions=(40, 200))
    try:
        while True:
            try:
                seen += child.read()
            except EOFError:
                break
            answer_prompt(lambda line: child.write(line + "\r"))
        code = child.wait()
    finally:
        child.close()
else:
    import pty
    import select

    master, slave = pty.openpty()
    try:
        with subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave) as child:
            os.close(slave)
            deadline = time.monotonic() + 90
            capture = bytearray()
            while time.monotonic() < deadline:
                if not select.select([master], [], [], 1)[0]:
                    if child.poll() is not None:
                        break
                    continue
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                if not data:
                    break
                capture.extend(data)
                seen = capture.decode("utf-8", errors="replace")
                answer_prompt(lambda line: os.write(master, (line + "\n").encode()))
            if child.poll() is None and time.monotonic() >= deadline:
                child.kill()
            code = child.wait(timeout=10)
    finally:
        os.close(master)
if steps:
    print("合成终端未收到原件确认提示", file=sys.stderr)
    code = 91
sys.stdout.buffer.write(seen.encode("utf-8", errors="replace"))
sys.exit(code)
