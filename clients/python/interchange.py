import json
import math
from itertools import islice

import pyarrow as pa

# Older releases support the pickle-based PyExtensionType.
if int(pa.__version__.split(".")[0]) < 21:
    raise ImportError("Microlytics interchange requires pyarrow >= 21")

import pyarrow.parquet as pq


_MAX = (1 << 64) - 1
_IDS = ("id", "actor", "session")
_REQUIRED = {*_IDS, "occurred_ms", "name"}
SCHEMA = pa.schema([
    *(pa.field(key, pa.uint64(), nullable=False) for key in (*_IDS, "occurred_ms")),
    pa.field("name", pa.string(), nullable=False),
    pa.field("properties", pa.string()),
])


def _validate_event(event):
    if type(event) is not dict or event.keys() - {"properties"} != _REQUIRED:
        raise ValueError("Invalid event fields")
    for key in _IDS:
        if type(event[key]) is not int or not 1 <= event[key] <= _MAX:
            raise ValueError(f"Invalid {key}")
    time = event["occurred_ms"]
    if type(time) is not int or not 0 <= time < _MAX:
        raise ValueError("Invalid occurred_ms")
    name = event["name"]
    if type(name) is not str or not 1 <= len(name.encode("utf-8")) <= 128:
        raise ValueError("Invalid event name")


def _validate_json(value):
    if type(value) is dict:
        for key, item in value.items():
            if type(key) is not str:
                raise ValueError("Expected string property key")
            key.encode("utf-8")
            _validate_json(item)
    elif type(value) is list:
        for item in value:
            _validate_json(item)
    elif type(value) is str:
        value.encode("utf-8")
    elif type(value) is float and math.isfinite(value):
        return
    elif value is not None and type(value) not in (int, bool):
        raise ValueError("Invalid JSON value")


def _properties(value):
    if type(value) is not dict:
        raise ValueError("Expected properties object")
    try:
        _validate_json(value)
    except RecursionError as exc:
        raise ValueError("Cyclic or deeply nested properties") from exc
    return value


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate property key")
    return obj


def _encode(event):
    _validate_event(event)
    properties = event.get("properties")
    if properties is not None:
        properties = json.dumps(_properties(properties), ensure_ascii=False,
                                allow_nan=False, separators=(",", ":"))
    return {**event, "properties": properties}


def _check_size(size):
    if type(size) is not int or not 1 <= size <= 10000:
        raise ValueError("Expected batch_size in 1..10000")


def _write(writer, events, size):
    rows = map(_encode, events)
    while batch := list(islice(rows, size)):
        writer.write_batch(pa.RecordBatch.from_pylist(batch, schema=SCHEMA))


def _read(schema, batches, size):
    if not schema.equals(SCHEMA):
        raise ValueError("Invalid Microlytics event schema")
    for batch in batches:
        batch.validate(full=True)
        for start in range(0, batch.num_rows, size):
            for event in batch.slice(start, size).to_pylist():
                _validate_event(event)
                text = event.pop("properties")
                if text is not None:
                    value = json.loads(text, object_pairs_hook=_unique_object)
                    event["properties"] = _properties(value)
                yield event


def write_ipc(events, sink, *, batch_size=10000):
    _check_size(batch_size)
    with pa.ipc.new_stream(sink, SCHEMA) as writer:
        _write(writer, events, batch_size)


def read_ipc(source, *, batch_size=10000):
    _check_size(batch_size)
    with pa.ipc.open_stream(source) as reader:
        yield from _read(reader.schema, reader, batch_size)


def write_parquet(events, sink, *, batch_size=10000):
    _check_size(batch_size)
    with pq.ParquetWriter(sink, SCHEMA) as writer:
        _write(writer, events, batch_size)


def read_parquet(source, *, batch_size=10000):
    _check_size(batch_size)
    with pq.ParquetFile(source, arrow_extensions_enabled=False) as reader:
        yield from _read(reader.schema_arrow, reader.iter_batches(batch_size), batch_size)
