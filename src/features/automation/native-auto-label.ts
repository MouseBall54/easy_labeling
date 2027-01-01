import type { LabelBox } from "../../domain/automation/auto-label.js";
import { getNativeBridge, NativeJobCancelledError } from "../../platform/native-bridge.js";

type Rect = Omit<LabelBox, "classId">;

/** A place auto_label (crates/el-core/src/auto_label.rs) found; `class` counts in the order the classes were sent. */
interface NativePlace { class: number; rect: Rect; cut: boolean; score: number; classMargin: number }
interface NativeImage {
  width: number;
  height: number;
  found: { boxes: NativePlace[]; classUnclear: boolean[]; unboxed: NativePlace[]; clear: boolean; absent: number[]; few: boolean; leftOut: number };
}
interface NativeFolder {
  /** Class, width, height and example boxes of every shape. */
  shapes: Array<[number, number, number, number]>;
  atBorder: "labelled" | "leftOut" | "notShown";
  examples: NativeImage[];
  images: Array<NativeImage | null>;
}

export interface FoundBox extends LabelBox { score: number; /** The image border cuts it. */ cut: boolean; /** Another class fits nearly as well. */ unclear?: true }
export interface FoundImage {
  width: number;
  height: number;
  boxes: FoundBox[];
  unboxed: FoundBox[];
  /** Objects and background are clearly apart. */
  clear: boolean;
  /** Classes every example shows and this image does not. */
  absent: string[];
  /** Far fewer objects than on any example. */
  few: boolean;
  /** Objects the border cuts, left out as on the examples. */
  leftOut: number;
}
export interface FoundFolder {
  shapes: Array<{ classId: string; width: number; height: number; examples: number }>;
  atBorder: NativeFolder["atBorder"];
  examples: FoundImage[];
  /** In the order of `images`; null where the page must decode the image. */
  images: Array<FoundImage | null>;
}

/**
 * Desktop app: finds the objects of the examples on every image in Rust, images in parallel. Null when there is no
 * native side, a path is unknown, the examples cannot be read there, or the call failed.
 */
export async function autoLabelNatively(input: {
  examples: ReadonlyArray<{ file: unknown; boxes: readonly LabelBox[] }>;
  images: readonly unknown[];
  signal?: AbortSignal;
  onProgress?(done: number, total: number): void;
}): Promise<FoundFolder | null> {
  const native = getNativeBridge("auto-label");
  if (!native) return null;
  const paths = input.images.map((image) => native.pathOf(image));
  const examplePaths = input.examples.map((example) => native.pathOf(example.file));
  if ([...paths, ...examplePaths].some((path) => path === null)) return null;
  const classes = [...new Set(input.examples.flatMap((example) => example.boxes.map((box) => box.classId)))];
  let folder: NativeFolder | null;
  try {
    folder = await native.runJob<NativeFolder | null>("auto_label_folder", (jobId) => ({
      request: {
        jobId, images: paths,
        examples: input.examples.map((example, index) => ({ path: examplePaths[index], boxes: example.boxes.map(({ classId, x0, y0, x1, y1 }) => [classes.indexOf(classId), { x0, y0, x1, y1 }]) }))
      }
    }), { signal: input.signal, onProgress: input.onProgress });
  } catch (error) {
    if (input.signal?.aborted || error instanceof NativeJobCancelledError) throw error;
    console.warn("Native auto-labelling failed; labelling on the TS path.", error);
    return null;
  }
  if (!folder || folder.images.length !== input.images.length) return null;
  const image = ({ width, height, found }: NativeImage): FoundImage => {
    const box = (place: NativePlace): FoundBox => ({
      classId: classes[place.class]!, score: Number(place.score.toFixed(2)), cut: place.cut,
      x0: Math.max(0, place.rect.x0), y0: Math.max(0, place.rect.y0), x1: Math.min(width, place.rect.x1), y1: Math.min(height, place.rect.y1)
    });
    return {
      width, height, clear: found.clear, few: found.few, leftOut: found.leftOut, absent: found.absent.map((index) => classes[index]!), unboxed: found.unboxed.map(box),
      boxes: found.boxes.map((place, index) => ({ ...box(place), ...(found.classUnclear[index] ? { unclear: true as const } : {}) }))
    };
  };
  return {
    atBorder: folder.atBorder,
    shapes: folder.shapes.map(([index, width, height, examples]) => ({ classId: classes[index]!, width: Math.round(width), height: Math.round(height), examples })),
    examples: folder.examples.map(image),
    images: folder.images.map((found) => found && image(found))
  };
}
