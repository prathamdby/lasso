// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";

import { Scope } from "../../src/core/scope";
import type { LassoFontBuffer } from "../../src/ui/host/fonts";
import { FONT_FAMILIES, registerFonts } from "../../src/ui/host/fonts";

type LoadOutcome = "load" | "reject" | "throw";

interface FontFixture {
  readonly doc: Document;
  readonly faces: Set<FontFace>;
  readonly wasCleared: () => boolean;
}

interface FontFixtureOptions {
  readonly addThrows?: boolean;
  readonly initialFaces?: readonly FontFace[];
  readonly withFonts?: boolean;
}

const createFontFixture = (options: FontFixtureOptions = {}): FontFixture => {
  const faces = new Set<FontFace>(options.initialFaces);
  let cleared = false;
  const fonts = {
    add: (face: FontFace): void => {
      if (options.addThrows === true) {
        throw new Error("FontFaceSet.add blocked");
      }
      faces.add(face);
    },
    clear: (): void => {
      cleared = true;
      faces.clear();
    },
    delete: (face: FontFace): boolean => faces.delete(face),
  };
  const documentValue = options.withFonts === false ? {} : { fonts };
  return {
    doc: documentValue as unknown as Document,
    faces,
    wasCleared: () => cleared,
  };
};

const createFakeFace = (family: string, outcome: LoadOutcome): FontFace => {
  const face = {
    family,
    load: (): Promise<FontFace> => {
      if (outcome === "throw") {
        throw new Error("FontFace.load threw");
      }
      if (outcome === "reject") {
        return Promise.reject(new Error("FontFace.load rejected"));
      }
      return Promise.resolve(face as unknown as FontFace);
    },
  };
  return face as unknown as FontFace;
};

const buffers: readonly LassoFontBuffer[] = [
  { data: new Uint8Array([1, 2, 3]), family: FONT_FAMILIES.sans },
  { data: new Uint8Array([4, 5, 6]), family: FONT_FAMILIES.mono },
];

describe("overlay fonts", () => {
  it("registers Lasso faces and removes only tracked faces on close", async () => {
    const pageFace = createFakeFace("Page Font", "load");
    const fixture = createFontFixture({ initialFaces: [pageFace] });
    const scope = new Scope();

    const registration = registerFonts({
      buffers,
      createFace: (family) => createFakeFace(family, "load"),
      doc: fixture.doc,
      scope,
    });

    expect(registration.faces.size).toBe(2);
    expect(fixture.faces.size).toBe(3);
    await expect(registration.ready).resolves.toBe("loaded");
    expect(registration.status).toBe("loaded");

    await scope.close();

    expect({
      cleared: fixture.wasCleared(),
      pageFacePresent: fixture.faces.has(pageFace),
      pageFaces: fixture.faces.size,
      tracked: registration.faces.size,
    }).toStrictEqual({
      cleared: false,
      pageFacePresent: true,
      pageFaces: 1,
      tracked: 0,
    });
  });

  it("degrades to system when the FontFace constructor throws", async () => {
    const fixture = createFontFixture();
    const scope = new Scope();

    const registration = registerFonts({
      buffers,
      createFace: () => {
        throw new Error("FontFace blocked");
      },
      doc: fixture.doc,
      scope,
    });

    expect(registration.status).toBe("system");
    expect(registration.faces.size).toBe(0);
    await expect(registration.ready).resolves.toBe("system");
    await expect(scope.close()).resolves.toBeUndefined();
    expect(fixture.faces.size).toBe(0);
  });

  it("degrades to system when FontFaceSet.add throws", async () => {
    const fixture = createFontFixture({ addThrows: true });
    const scope = new Scope();

    const registration = registerFonts({
      buffers,
      createFace: (family) => createFakeFace(family, "load"),
      doc: fixture.doc,
      scope,
    });

    expect(registration.status).toBe("system");
    expect(registration.faces.size).toBe(0);
    await expect(registration.ready).resolves.toBe("system");
    await expect(scope.close()).resolves.toBeUndefined();
  });

  it("degrades to system when a font load rejects", async () => {
    const fixture = createFontFixture();
    const scope = new Scope();

    const registration = registerFonts({
      buffers,
      createFace: (family) => createFakeFace(family, "reject"),
      doc: fixture.doc,
      scope,
    });

    expect(registration.faces.size).toBe(2);
    await expect(registration.ready).resolves.toBe("system");
    expect(registration.status).toBe("system");
    await expect(scope.close()).resolves.toBeUndefined();
    expect(fixture.faces.size).toBe(0);
  });

  it("degrades to system when a font load throws synchronously", async () => {
    const fixture = createFontFixture();
    const scope = new Scope();

    const registration = registerFonts({
      buffers,
      createFace: (family) => createFakeFace(family, "throw"),
      doc: fixture.doc,
      scope,
    });

    expect(registration.status).toBe("system");
    await expect(registration.ready).resolves.toBe("system");
    await expect(scope.close()).resolves.toBeUndefined();
  });

  it("degrades to system when document.fonts is unavailable", async () => {
    const fixture = createFontFixture({ withFonts: false });
    const scope = new Scope();

    const registration = registerFonts({
      buffers,
      createFace: (family) => createFakeFace(family, "load"),
      doc: fixture.doc,
      scope,
    });

    await expect(registration.ready).resolves.toBe("system");
    expect(registration.status).toBe("system");
    await expect(scope.close()).resolves.toBeUndefined();
  });

  it("defaults cleanly without font buffers", async () => {
    const fixture = createFontFixture();
    const scope = new Scope();

    const registration = registerFonts({ doc: fixture.doc, scope });

    expect(registration.faces.size).toBe(0);
    await expect(registration.ready).resolves.toBe("system");
    await expect(scope.close()).resolves.toBeUndefined();
    expect(fixture.faces.size).toBe(0);
    expect(fixture.wasCleared()).toBeFalsy();
  });
});
