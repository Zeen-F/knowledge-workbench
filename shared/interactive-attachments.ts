import { relativePathSchema } from "./contracts.ts";

/** A standard Markdown destination naming one HTML file next to its note. */
export function interactiveAttachmentName(target: string): string | undefined {
  if (/[?#]/.test(target)) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(target.replace(/^\.\//, ""));
  } catch {
    return undefined;
  }
  if (
    !/^.+\.interactive\.html$/i.test(name) ||
    name.includes("/") ||
    !relativePathSchema.safeParse(name).success
  )
    return undefined;
  return name;
}
