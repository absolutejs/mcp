// Bind the JSON wire representation. Only accept values the peer receives intact.
export function toolFingerprint(name: string, input: unknown) {
  const encoded = JSON.stringify([name, input], (_, v) => {
    if (
      v === undefined ||
      typeof v === "function" ||
      typeof v === "symbol" ||
      (typeof v === "number" && !Number.isFinite(v))
    )
      throw Error("Invalid tool input");
    return v;
  });
  if (
    !name.trim() ||
    name.length > 512 ||
    new TextEncoder().encode(encoded).length > 1048576
  )
    throw Error("Invalid tool request");
  return encoded;
}
