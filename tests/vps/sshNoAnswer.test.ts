import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SshNoAnswerError, testSsh } from "../../src/vps/ssh.js";

const attempt = (port: number): Promise<unknown> => testSsh({ host: "127.0.0.1", port, username: "root", password: "x" }).then(() => null, (error: unknown) => error);

describe("SSH without an answer", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("does not count a refused connection as no answer", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const error = await attempt(port);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SshNoAnswerError);
  });

  it("counts a connection that never completes as no answer", async () => {
    vi.useFakeTimers();
    vi.spyOn(net, "createConnection").mockReturnValue(new net.Socket());
    const result = attempt(22);
    await vi.advanceTimersByTimeAsync(7_100);
    expect(await result).toBeInstanceOf(SshNoAnswerError);
  });

  it("counts the operating system's own timeout as no answer", async () => {
    const socket = new net.Socket();
    vi.spyOn(net, "createConnection").mockReturnValue(socket);
    const result = attempt(22);
    await vi.waitFor(() => expect(socket.listenerCount("error")).toBeGreaterThan(0));
    socket.emit("error", Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    expect(await result).toBeInstanceOf(SshNoAnswerError);
  });
});
