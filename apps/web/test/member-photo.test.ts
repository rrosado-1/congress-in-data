import { describe, expect, it } from "vitest";
import { memberInitials, memberPhotoUrl, photoCreditLine } from "../lib/member-photo";
import { personLd } from "../lib/page-meta";

describe("memberPhotoUrl", () => {
  it("shows only Congress.gov member photos", () => {
    expect(memberPhotoUrl("https://www.congress.gov/img/member/h001082_200.jpg")).toBe("https://www.congress.gov/img/member/h001082_200.jpg");
    expect(memberPhotoUrl("https://congress.gov/img/member/a.png")).toBe("https://congress.gov/img/member/a.png");
    for (const bad of [null, undefined, "", "http://www.congress.gov/img/member/a.jpg", "https://evil.example/img/member/a.jpg", "https://www.congress.gov/img/member/a.jpg?x", "javascript:alert(1)"]) {
      expect(memberPhotoUrl(bad), String(bad)).toBeNull();
    }
  });
});

describe("memberInitials", () => {
  it("takes the first letter of each name", () => {
    expect(memberInitials("Nancy", "Pelosi")).toBe("NP");
    expect(memberInitials("Ángel", "'Ortiz")).toBe("ÁO");
    expect(memberInitials("", "")).toBe("?");
  });
});

describe("photoCreditLine", () => {
  it("credits the photo as Congress.gov does", () => {
    expect(photoCreditLine("Image courtesy of the Member")).toBe("Photo: Image courtesy of the Member, via Congress.gov");
    expect(photoCreditLine(null)).toBe("Photo: Congress.gov");
  });
});

describe("personLd", () => {
  it("adds the photo when there is one", () => {
    const base = { bioguide_id: "Q900001", full_name: "Avery Example" };
    expect(personLd("https://x.test", { ...base, depiction_url: "https://www.congress.gov/img/member/q900001_200.jpg" })).toMatchObject({ image: "https://www.congress.gov/img/member/q900001_200.jpg" });
    expect(personLd("https://x.test", { ...base, depiction_url: null })).not.toHaveProperty("image");
  });
});
