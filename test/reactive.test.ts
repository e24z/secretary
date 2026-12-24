import { afterEach, expect, it, vi } from "vitest";
import { waitForDeadline } from "../src/reactive";

afterEach(() => vi.useRealTimers());

it("checks the server at an expired review deadline and honors an extension", async () => {
  vi.useFakeTimers();
  let update!: (value: number | null) => void;
  const unsubscribe = vi.fn();
  const read = vi.fn().mockResolvedValueOnce(Date.now() + 3_000).mockResolvedValueOnce(null);
  const done = waitForDeadline((next) => { update = next; return unsubscribe; }, read);
  update(Date.now() + 1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(unsubscribe).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2_000);
  await done;
  expect(unsubscribe).toHaveBeenCalledOnce();
});
