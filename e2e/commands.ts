import type { BrowserCommand } from "vitest/node";

/** One step of the pointer, in css px of the test page (the iframe the test runs in) */
export type MouseStep =
  { type: "move"; x: number; y: number; steps?: number } | { type: "down" | "up"; button?: "left" | "right" } | { type: "key"; key: "down" | "up"; name: string };

/**
 * Trusted mouse input through Playwright (userEvent has no coordinates). The test page is an iframe, so the points are
 * moved by its place in the page (and its scale, if the orchestrator shrank it)
 */
export const mouse: BrowserCommand<[steps: MouseStep[]]> = async (ctx, steps) => {
  const frame = await ctx.frame();
  const element = await frame.frameElement();
  const box = await element.boundingBox();
  if (box === null) throw new Error("the test iframe is not laid out");
  const scale = box.width / (await element.evaluate((e) => (e as HTMLIFrameElement).clientWidth || 1));
  for (const step of steps) {
    if (step.type === "move") {
      await ctx.page.mouse.move(box.x + step.x * scale, box.y + step.y * scale, { steps: step.steps ?? 1 });
    } else if (step.type === "key") {
      await (step.key === "down" ? ctx.page.keyboard.down(step.name) : ctx.page.keyboard.up(step.name));
    } else {
      await ctx.page.mouse[step.type]({ button: step.button ?? "left" });
    }
  }
};
