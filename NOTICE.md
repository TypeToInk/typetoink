# Notices and credits

## Samsung

TypeToInk is an independent project. It is not affiliated with, endorsed by or sponsored by
Samsung. Samsung and Samsung Notes are trademarks of Samsung Electronics Co., Ltd. The names are
used only to describe file compatibility.

## File format research

The `.sdocx` structures written by this library follow the public reverse-engineering notes of
[twangodev/sdocx](https://github.com/twangodev/sdocx) (GPL-3.0), in particular
`docs/reverse-engineering/file-format.md`. No code from that project is included here; TypeToInk is
an independent implementation. Its `sdocx-cli --verify-integrity` is used in our tests as an
independent check of the files we write.

## Hershey fonts

The built-in fonts (`src/typetoink/fonts/*.json`, `web/fonts/*.json`) are converted from the
Hershey font data distributed at [kamalmostafa/hershey-fonts](https://github.com/kamalmostafa/hershey-fonts)
under its use and redistribution notice, which requires these acknowledgements:

- The Hershey Fonts were originally created by Dr. A. V. Hershey while working at the U. S. National
  Bureau of Standards.
- The format of the Font data in this distribution was originally created by James Hurt,
  Cognition, Inc., 900 Technology Park Drive, Billerica, MA 01821.

The font data is converted to TypeToInk's JSON stroke format (see `tools/hershey_to_json.py`), not
to the NTIS format.
