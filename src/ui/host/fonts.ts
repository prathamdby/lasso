/**
 * Lasso overlay fonts.
 *
 * Font bytes are registered as binary `FontFace` objects, so no URL fetch
 * exists for a page's `font-src` policy to block. Registration never waits for
 * rendering: the overlay paints with its token stacks immediately and swaps to
 * Geist if and when each load resolves. Disposal deletes only the exact faces
 * this module created, never the page's.
 */

import type { Scope } from "../../core/scope";

export const FONT_FAMILIES = {
  mono: "Lasso Geist Mono",
  sans: "Lasso Geist",
} as const;

export type LassoFontFamily =
  (typeof FONT_FAMILIES)[keyof typeof FONT_FAMILIES];

export type FontStatus = "loaded" | "system";

export interface LassoFontBuffer {
  readonly data: BufferSource;
  readonly family: LassoFontFamily;
}

export interface FontRegistration {
  readonly faces: ReadonlySet<FontFace>;
  readonly ready: Promise<FontStatus>;
  readonly status: FontStatus;
}

export interface RegisterFontsOptions {
  readonly buffers?: readonly LassoFontBuffer[] | undefined;
  readonly createFace?:
    | ((
        family: LassoFontFamily,
        data: BufferSource,
        descriptors: FontFaceDescriptors
      ) => FontFace)
    | undefined;
  readonly doc?: Document | undefined;
  readonly scope: Scope;
}

const FONT_DESCRIPTORS: FontFaceDescriptors = { weight: "100 900" };

const isLassoFontFamily = (family: string): family is LassoFontFamily =>
  family === FONT_FAMILIES.sans || family === FONT_FAMILIES.mono;

const createFontFace = (
  family: LassoFontFamily,
  data: BufferSource,
  descriptors: FontFaceDescriptors
): FontFace => new FontFace(family, data, descriptors);

const makeRegistration = (
  getStatus: () => FontStatus,
  faces: ReadonlySet<FontFace>,
  ready: Promise<FontStatus>
): FontRegistration => ({
  faces,
  get status(): FontStatus {
    return getStatus();
  },
  ready,
});

/**
 * Register the supplied Lasso font buffers and track every accepted face.
 * Buffers are optional: an empty list is the ordinary build-without-assets and
 * test path, and it reports `system` without touching the document.
 */
export const registerFonts = (
  options: RegisterFontsOptions
): FontRegistration => {
  const doc = options.doc ?? document;
  const sources = (options.buffers ?? []).filter((buffer) =>
    isLassoFontFamily(buffer.family)
  );
  const faces = new Set<FontFace>();

  if (sources.length === 0) {
    return makeRegistration(() => "system", faces, Promise.resolve("system"));
  }

  let status: FontStatus = "loaded";
  const markSystem = (): void => {
    status = "system";
  };
  const watchLoad = async (face: FontFace): Promise<void> => {
    try {
      await face.load();
    } catch (error) {
      void error;
      markSystem();
    }
  };

  options.scope.defer(() => {
    const collection: FontFaceSet | undefined = doc.fonts;
    if (collection === undefined) {
      return;
    }
    for (const face of faces) {
      try {
        collection.delete(face);
      } catch (error) {
        void error;
      }
    }
    faces.clear();
  });

  const loads: Promise<void>[] = [];
  const createFace = options.createFace ?? createFontFace;

  for (const source of sources) {
    try {
      const face = createFace(source.family, source.data, FONT_DESCRIPTORS);
      const collection: FontFaceSet | undefined = doc.fonts;
      if (collection === undefined) {
        markSystem();
        continue;
      }
      collection.add(face);
      faces.add(face);
      loads.push(watchLoad(face));
    } catch (error) {
      void error;
      markSystem();
    }
  }

  const ready = Promise.all(loads).then(() => status);
  return makeRegistration(() => status, faces, ready);
};
