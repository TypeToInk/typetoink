# What TypeToInk writes into a .sdocx file

This is a short map of the structures `src/typetoink/sdocx.py` produces. The detailed public
reverse-engineering notes live in [twangodev/sdocx](https://github.com/twangodev/sdocx/tree/main/docs/reverse-engineering);
this page only lists the subset and the values TypeToInk uses. All numbers are little-endian.
Strings are a `u16` count of UTF-16 code units followed by UTF-16LE text.

## Archive

ZIP members, in this order:

| Member | Content | Compression |
| --- | --- | --- |
| `pageIdInfo.dat` | note hash (32 bytes), `u16` page count, then per page: id string + page hash | deflate |
| `<page uuid>.page` | one page | deflate |
| `media/mediaInfo.dat` | `u32` 5500, `u16` count, sized records, `EOFX` | deflate |
| `media/<id>@<name>` | PNG or JPEG bytes | stored |
| `note.note` | document header, title, body, settings, SHA-256 trailer | deflate |
| `end_tag.bin` | document summary ending in `Document for S-Pen SDK` | deflate |

The end tag is appended once more after the ZIP end-of-central-directory record.

## Hashes

```text
identity(id, time) = SHA256(id + decimal(time))        time in microseconds
object hash        = identity(object id, object time)
layer hash         = SHA256(object hashes, depth first || identity(layer id, layer time))
page hash          = SHA256(layer hashes || identity(page id, page time))
note hash          = SHA256(note.note without its last 32 bytes) = last 32 bytes of note.note
```

`pageIdInfo.dat` repeats the note hash and every page hash. `typetoink.verify()` checks all of them.

## Frames

Objects are chains of frames. Each frame is `u32 size, i16 type, u32 flexible offset` followed by a
length-prefixed property mask and field mask, fixed fields, then the flexible fields named by the
field mask in bit order.

| Object | Frames | Notes |
| --- | --- | --- |
| stroke | 0 + 1 | base: id, time, bounds; stroke: points, pressure, time, tilt, orientation, pen style |
| image | 0 + 6 + 7 + 3 | rectangle shape with an image fill that names the media id |
| note title / body | 0 + 6 + 7 + 2 | empty text with default margins |

## Stroke points

```text
u16 n
f64 x0, f64 y0
n - 1 times: u16 dx, u16 dy        sign bit 15, magnitude in 1/32 unit
f32 p0, n - 1 times u16 dp         sign bit 15, magnitude in 1/4096
i32 t0, n - 1 times u16 dt         milliseconds
f32 tilt, n - 1 deltas; f32 orientation, n - 1 deltas
2 bytes tool type
```

Deltas are taken from the quantized running position so rounding never accumulates; a delta larger
than 1023 units is split by inserting points.

Pen style (28 bytes, field mask `0x258e`): advanced-setting string id, ARGB colour, width,
pen-name string id, fixed width, particle density, initial tolerance. The string ids point into the
note's string table, which names the ink pen.

## Page

Page canvas: 1440 units wide; A4 portrait is 1440 x 2036. The page header carries the id, time,
content bounds, background mode, background colour, background width and the paper template id
(0 plain, 1 to 3 lines, 4 to 6 grid, 7 to 9 dots, narrow to wide). Ruled paper lines are
`size * 1.35 * 4` units apart, with size 12, 17 or 28.

One layer per page, with its own id and time. The page ends with the page hash and the ASCII text
`Page for SAMSUNG S-Pen SDK`.
