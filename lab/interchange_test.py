import io
import json
import tempfile
import unittest
from pathlib import Path

try:
    import pyarrow as pa
except ModuleNotFoundError as exc:
    if exc.name != "pyarrow":
        raise
    raise unittest.SkipTest("Optional pyarrow dependency missing") from exc

import pyarrow.parquet as pq

from client import interchange as adapter


MAX = (1 << 64) - 1
EVENT = dict(id=MAX, actor=2**63, session=2**53 + 1, occurred_ms=MAX - 1,
             name="🌍" * 32)
PROPERTIES = {"語": [True, None, {"\0": "👋\n", "n": MAX}, -1.25]}
EVENTS = [EVENT, dict(EVENT, occurred_ms=0, properties={}),
          dict(EVENT, properties=PROPERTIES)]
SCHEMA = pa.schema([
    ("id", pa.uint64(), False), ("actor", pa.uint64(), False),
    ("session", pa.uint64(), False), ("occurred_ms", pa.uint64(), False),
    ("name", pa.string(), False), ("properties", pa.string(), True),
])


class InterchangeTest(unittest.TestCase):
    def test_ipc_stream(self):
        stream = io.BytesIO()
        adapter.write_ipc(iter(EVENTS), stream, batch_size=2)
        stream.seek(0)
        with pa.ipc.open_stream(stream) as reader:
            self.assertEqual(reader.schema, SCHEMA)
            batches = list(reader)
        self.assertEqual([len(batch) for batch in batches], [2, 1])
        self.assertEqual(batches[0]["properties"].to_pylist(), [None, "{}"])
        self.assertEqual(json.loads(batches[1]["properties"][0].as_py()), PROPERTIES)
        self.assertEqual(list(adapter.read_ipc(stream.getvalue(), batch_size=1)), EVENTS)

    def test_parquet_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.parquet"
            adapter.write_parquet(iter(EVENTS), path, batch_size=2)
            with pq.ParquetFile(path) as file:
                self.assertEqual(file.schema_arrow, SCHEMA)
                self.assertEqual(file.num_row_groups, 2)
                rows = file.read().to_pylist()
            self.assertEqual(rows[0], dict(EVENT, properties=None))
            self.assertEqual(json.loads(rows[2]["properties"]), PROPERTIES)
            self.assertEqual(list(adapter.read_parquet(path, batch_size=1)), EVENTS)

    def test_empty(self):
        for write, read in [(adapter.write_ipc, adapter.read_ipc),
                            (adapter.write_parquet, adapter.read_parquet)]:
            stream = io.BytesIO()
            write([], stream)
            stream.seek(0)
            self.assertEqual(list(read(stream)), [])

    def test_invalid_input(self):
        invalid = [None, {}, dict(EVENT, extra=1), dict(EVENT, id=True),
                   dict(EVENT, actor=0), dict(EVENT, session=MAX + 1),
                   dict(EVENT, occurred_ms=-1), dict(EVENT, occurred_ms=MAX),
                   dict(EVENT, name=""), dict(EVENT, name="é" * 65),
                   dict(EVENT, name="\ud800")]
        for value in [[], {1: "a"}, {"a": (1,)}, {"a": [float("inf")]},
                      {"a": float("nan")}, {"a": "\ud800"}]:
            invalid.append(dict(EVENT, properties=value))
        for write in (adapter.write_ipc, adapter.write_parquet):
            for row in invalid:
                with self.subTest(write=write, row=row), self.assertRaises(ValueError):
                    write([row], io.BytesIO())
            for size in (0, True, 10001):
                with self.assertRaises(ValueError):
                    write([], io.BytesIO(), batch_size=size)

    def test_external_files(self):
        def decode(table, parquet):
            sink = io.BytesIO()
            if parquet:
                pq.write_table(table, sink)
            else:
                with pa.ipc.new_stream(sink, table.schema) as writer:
                    writer.write_table(table)
            sink.seek(0)
            return list((adapter.read_parquet if parquet else adapter.read_ipc)(sink))

        for parquet in (False, True):
            valid = pa.Table.from_pylist([dict(EVENT, properties='{"x":42}')], schema=SCHEMA)
            self.assertEqual(decode(valid, parquet), [dict(EVENT, properties={"x": 42})])
            with self.assertRaisesRegex(ValueError, "schema"):
                decode(valid.drop(["actor"]), parquet)
            for text in ["bad", "null", "[]", '{"x":1,"x":2}', '{"x":NaN}',
                         '{"x":1e999}', r'{"x":"\udfff"}']:
                table = pa.Table.from_pylist([dict(EVENT, properties=text)], schema=SCHEMA)
                with self.subTest(parquet=parquet, text=text), self.assertRaises(ValueError):
                    decode(table, parquet)
            with self.assertRaisesRegex(ValueError, "Invalid id"):
                decode(pa.Table.from_pylist([dict(EVENT, id=0)], schema=SCHEMA), parquet)
