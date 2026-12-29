import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function verificationRecord(dir: string, path: string) {
    function empty(engine: string) {
        const file = `${engine}.verify.log`;
        const log = readFileSync(join(dir, file), "utf8").trim();
        const match = /^(?:.*[\\/])?(\w+): verified all 129 trials; empty matches: (.+)$/.exec(log);
        assert(match && match[1] === engine, `${file}: expected 129 verified trials`);
        const ids = match[2] === "none" ? [] : match[2].split(", ");
        const ordered = Array.from({ length: 43 }, (_, i) => `Q${i + 1}`).filter(q => ids.includes(q));
        assert.deepEqual(ids, ordered, `${file}: invalid empty matches`);
        return ids;
    }
    const ids = empty("clickhouse");
    assert.deepEqual(ids, empty("microlytics"), "clickhouse.verify.log and microlytics.verify.log disagree");
    return {
        verifiedTrials: 258, verifiedTrialsByEngine: { clickhouse: 129, microlytics: 129 },
        emptyResultQueriesOnBothEngines: ids,
        ...(path === "Engine.sql" ? { microlyticsPath: path, fallback: false } : {}),
    };
}
