type Values = ArrayLike<number | bigint>;
type NativeEvents = {
    ids: Values;
    sessions: Values;
    actors: Values;
    occurred_ms: Values;
    name: string;
};

const max = (1n << 64n) - 1n;
const utf8 = new TextEncoder();
const table = new Uint32Array(256);
for (let i = 0; i < table.length; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    table[i] = crc;
}

function mode(range: number, consecutive: boolean) {
    if (range === 0) return 0;
    if (consecutive) return 255;
    return range <= 255 ? 1 : range <= 65535 ? 2 : range <= 0xffffffff ? 4 : 8;
}

function wideColumn(values: Values, time: boolean) {
    const min = time ? 0n : 1n;
    const limit = time ? max - 1n : max;
    let base = max, high = 0n, consecutive = true;
    const data = new BigUint64Array(values.length);
    for (let i = 0; i < data.length; i++) {
        const value = values[i];
        if (typeof value !== "bigint" && !Number.isSafeInteger(value)) throw new RangeError("Invalid integer");
        const n = BigInt(value);
        if (n < min || n > limit) throw new RangeError("Value out of range");
        data[i] = n;
        if (n < base) base = n;
        if (n > high) high = n;
        if (i && n !== data[i - 1] + 1n) consecutive = false;
    }
    return { data, base, mode: mode(Number(high - base), consecutive) };
}

function column(values: Values, time: boolean) {
    const min = time ? 0 : 1;
    let base = Infinity, high = 0, consecutive = true;
    for (let i = 0; i < values.length; i++) {
        const n = values[i];
        if (typeof n !== "number") return wideColumn(values, time);
        if (!Number.isSafeInteger(n) || n < min) throw new RangeError("Invalid integer");
        if (i && n !== high + 1) consecutive = false;
        if (n < base) base = n;
        if (n > high) high = n;
    }
    return { data: values as ArrayLike<number>, base, mode: mode(high - base, consecutive) };
}

export function encodeNative({ ids, sessions, actors, occurred_ms, name }: NativeEvents): Uint8Array {
    const rows = ids.length;
    if (!Number.isInteger(rows) || rows < 1 || rows > 10000 ||
        sessions.length !== rows || actors.length !== rows || occurred_ms.length !== rows) {
        throw new RangeError("Expected four equal columns of 1..10000 rows");
    }
    if (typeof name !== "string" || !name.length || name.length > 128 || /[\ud800-\udfff]/u.test(name)) {
        throw new RangeError("Invalid event name");
    }
    const text = utf8.encode(name);
    if (text.length > 128) throw new RangeError("Event name exceeds 128 UTF-8 bytes");

    const columns = [column(ids, false), column(sessions, false), column(actors, false), column(occurred_ms, true)];
    let size = 13 + text.length + 4 * 8 + 4;
    for (const col of columns) if (col.mode !== 255) size += rows * col.mode;
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    bytes.set([0x4d, 0x4c, 0x4e, 0x31]);
    view.setUint32(4, rows, true);
    bytes[8] = text.length;
    bytes.set(text, 13);
    let offset = 13 + text.length;
    for (const [index, col] of columns.entries()) {
        bytes[9 + index] = col.mode;
        view.setBigUint64(offset, BigInt(col.base), true);
        offset += 8;
        if (col.mode === 0 || col.mode === 255) continue;
        const { base, data } = col;
        if (typeof base === "bigint") {
            for (let i = 0; i < rows; i++) {
                const delta = (data[i] as bigint) - base;
                if (col.mode === 8) view.setBigUint64(offset, delta, true);
                else if (col.mode === 4) view.setUint32(offset, Number(delta), true);
                else if (col.mode === 2) view.setUint16(offset, Number(delta), true);
                else bytes[offset] = Number(delta);
                offset += col.mode;
            }
        } else {
            const values = data as ArrayLike<number>;
            switch (col.mode) {
                case 1:
                    for (let i = 0; i < rows; i++) bytes[offset++] = values[i] - base;
                    break;
                case 2:
                    for (let i = 0; i < rows; i++, offset += 2) view.setUint16(offset, values[i] - base, true);
                    break;
                case 4:
                    for (let i = 0; i < rows; i++, offset += 4) view.setUint32(offset, values[i] - base, true);
                    break;
                case 8:
                    for (let i = 0; i < rows; i++, offset += 8) view.setBigUint64(offset, BigInt(values[i] - base), true);
            }
        }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < offset; i++) crc = (crc >>> 8) ^ table[(crc ^ bytes[i]) & 255];
    view.setUint32(offset, ~crc, true);
    return bytes;
}
