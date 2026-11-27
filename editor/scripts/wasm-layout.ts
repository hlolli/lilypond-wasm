type Limits = { minimum: number };

// Read the core Wasm declarations after WebAssembly.compile has validated them.
// Module.imports() and Module.exports() need not report table or memory limits.
export function readWasmLayout(bytes: Uint8Array) {
  let offset = 8; // Skip the magic and version.
  const decoder = new TextDecoder();
  const tables: Limits[] = [];
  const exportedTableIndices = new Map<string, number>();
  const importedTables: Limits[] = [];
  const importedMemories: Limits[] = [];

  function readByte() {
    if (offset >= bytes.length) throw new Error("Unexpected end of Wasm declarations");
    return bytes[offset++];
  }

  function readUnsigned() {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = readByte();
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  }

  function readName() {
    const length = readUnsigned();
    const name = decoder.decode(bytes.subarray(offset, offset + length));
    offset += length;
    return name;
  }

  function readLimits(): Limits {
    const flags = readUnsigned();
    if (flags > 1) throw new Error("Expected a 32-bit, unshared Wasm limit");
    const minimum = readUnsigned();
    if (flags === 1) readUnsigned();
    return { minimum };
  }

  function readTable() {
    if (readByte() !== 0x70) throw new Error("Expected a Wasm function table");
    return readLimits();
  }

  while (offset < bytes.length) {
    const section = readByte();
    const size = readUnsigned();
    const end = offset + size;
    if (section === 2) {
      for (let remaining = readUnsigned(); remaining > 0; remaining--) {
        readName(); // Module name.
        readName(); // Field name.
        const kind = readByte();
        switch (kind) {
          case 0: // Function type index.
            readUnsigned();
            break;
          case 1:
            importedTables.push(readTable());
            break;
          case 2:
            importedMemories.push(readLimits());
            break;
          case 3: // Global value type and mutability.
            if ([0x63, 0x64].includes(readByte())) {
              throw new Error("Unexpected Wasm global reference type");
            }
            readByte();
            break;
          case 4: // Tag attribute and type index.
            readByte();
            readUnsigned();
            break;
          default:
            throw new Error(`Unexpected Wasm import kind ${kind}`);
        }
      }
    } else if (section === 4) {
      for (let remaining = readUnsigned(); remaining > 0; remaining--) {
        tables.push(readTable());
      }
    } else if (section === 7) {
      for (let remaining = readUnsigned(); remaining > 0; remaining--) {
        const name = readName();
        const kind = readByte();
        const index = readUnsigned();
        if (kind === 1) exportedTableIndices.set(name, index);
      }
    }
    offset = end;
  }

  const tableIndex = [...importedTables, ...tables];
  return {
    importedMemories,
    importedTables,
    exportedTables: new Map([...exportedTableIndices].map(([name, index]) =>
      [name, tableIndex[index]],
    )),
  };
}
