import { describe, expect, it, vi } from "vitest";
import { postWorkerJson } from "../container/callback.ts";

describe("postWorkerJson", () => {
  it("retries network errors and delivers on a later attempt", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const result = await postWorkerJson(
      "https://worker.test/internal/jobs/job/complete",
      "token",
      { success: true },
      fetchImpl
    );

    expect(result.delivered).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 409", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("not running", { status: 409 }));

    const result = await postWorkerJson(
      "https://worker.test/internal/jobs/job/complete",
      "token",
      { success: true },
      fetchImpl
    );

    expect(result).toMatchObject({ delivered: false, status: 409 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a 503 and delivers the next attempt", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const result = await postWorkerJson(
      "https://worker.test/internal/jobs/job/complete",
      "token",
      { success: false, error: "clone failed" },
      fetchImpl
    );

    expect(result.delivered).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
