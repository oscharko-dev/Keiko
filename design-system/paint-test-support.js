import assert from "node:assert/strict";

/** Verify the painted track, including the native shadow parts that CSSOM cannot inspect.
 * @param {import("@playwright/test").Locator} control
 * @param {readonly [string, string]} tokens */
export async function assertTrackPaint(control, tokens) {
  const png = await control.screenshot({ scale: "css" });
  const { actual, expected } = await control.evaluate(
    async (element, { data, colors }) => {
      const bitmap = new window.Image();
      bitmap.src = "data:image/png;base64," + data;
      await bitmap.decode();
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const drawing = canvas.getContext("2d");
      if (!drawing) throw new Error("Cannot read control paint");
      drawing.drawImage(bitmap, 0, 0);
      // These points are inside the two halves of the specimen and clear of the thumb and edges.
      const actual = [0.2, 0.8].map((x) =>
        Array.from(
          drawing.getImageData(Math.floor(bitmap.width * x), Math.floor(bitmap.height / 2), 1, 1)
            .data,
        ),
      );
      const theme = getComputedStyle(element);
      const expected = colors.map((token) => {
        drawing.clearRect(0, 0, 1, 1);
        drawing.fillStyle = theme.getPropertyValue(token).trim();
        drawing.fillRect(0, 0, 1, 1);
        return Array.from(drawing.getImageData(0, 0, 1, 1).data);
      });
      return { actual, expected };
    },
    { data: png.toString("base64"), colors: tokens },
  );
  // Compositing a token colour into a screenshot may round a channel by one step.
  const tolerance = 1;
  const [fill, track] = expected;
  assert.ok(
    fill?.some(
      (channel, index) => Math.abs(channel - (track?.[index] ?? Number.NaN)) > 2 * tolerance,
    ),
    "track and fill rounding ranges overlap",
  );
  const drift = actual.flatMap((pixel, half) =>
    pixel.map((channel, index) => Math.abs(channel - (expected[half]?.[index] ?? Number.NaN))),
  );
  assert.ok(
    drift.every((step) => step <= tolerance),
    JSON.stringify({ actual, expected }),
  );
}
