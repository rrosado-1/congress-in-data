import { ImageResponse } from "next/og";

/**
 * The image shown when a page is shared, the same for every page. Built once at build time (it
 * reads no request data), with the font bundled in next/og.
 */
export const alt = "congress-in-data: roll calls, bills, members and committees of the US House and Senate";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const TEAL = "#0b5d63";
const DOTS: [number, number, boolean][] = [
  [0, 0, true], [1, 0, true], [2, 0, true],
  [0, 1, true], [1, 1, true], [2, 1, false],
  [0, 2, true], [1, 2, false], [2, 2, false],
];

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "center", padding: "0 96px", background: "#ffffff", color: "#14161a" }}>
        <div style={{ display: "flex", position: "relative", width: 132, height: 132, marginBottom: 48 }}>
          {DOTS.map(([x, y, filled], i) => (
            <div
              key={i}
              style={{
                position: "absolute",
                left: x * 48,
                top: y * 48,
                width: 36,
                height: 36,
                borderRadius: 18,
                background: filled ? TEAL : "transparent",
                border: filled ? "none" : `6px solid ${TEAL}`,
              }}
            />
          ))}
        </div>
        <div style={{ fontSize: 84, letterSpacing: -2 }}>congress-in-data</div>
        <div style={{ fontSize: 38, color: "#596067", marginTop: 20, maxWidth: 960 }}>
          Every roll call, every bill, and how each party and member votes in the US House and Senate.
        </div>
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 16, background: TEAL }} />
      </div>
    ),
    size,
  );
}
