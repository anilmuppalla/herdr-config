// The macOS clipboard for Send to agent, run with `osascript -l JavaScript clipboard.js`:
//   save <dir>              copies every item and type (text, images, files) into <dir>
//   set <text>              puts <text> on the clipboard and prints the clipboard's change count
//   restore <dir> <count>   puts the saved clipboard back, only if nothing was copied since
//                           the change count <count> (so a copy made meanwhile is kept)
ObjC.import("AppKit");
ObjC.import("Foundation");

function run(argv) {
  const pb = $.NSPasteboard.generalPasteboard;
  const [cmd, a, b] = argv;
  if (cmd === "save") {
    $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(a, true, $(), $());
    const items = pb.pasteboardItems, manifest = [];
    for (let i = 0; items && i < items.count; i++) {
      const item = items.objectAtIndex(i), types = item.types, entry = [];
      for (let j = 0; j < types.count; j++) {
        const type = types.objectAtIndex(j).js, data = item.dataForType(type);
        if (!data || data.isNil()) continue;
        const file = `${a}/${i}-${j}`;
        data.writeToFileAtomically(file, true);
        entry.push([type, file]);
      }
      manifest.push(entry);
    }
    $(JSON.stringify(manifest)).writeToFileAtomicallyEncodingError(`${a}/manifest.json`, true, $.NSUTF8StringEncoding, $());
    return String(pb.changeCount);
  }
  if (cmd === "set") {
    pb.clearContents;
    pb.setStringForType($(a), $.NSPasteboardTypeString);
    return String(pb.changeCount);
  }
  if (cmd === "restore") {
    if (String(pb.changeCount) !== b) return "kept";
    const text = $.NSString.stringWithContentsOfFileEncodingError(`${a}/manifest.json`, $.NSUTF8StringEncoding, $());
    const manifest = JSON.parse(text.js);
    pb.clearContents;
    const items = manifest.map((entry) => {
      const item = $.NSPasteboardItem.alloc.init;
      for (const [type, file] of entry) item.setDataForType($.NSData.dataWithContentsOfFile(file), type);
      return item;
    });
    if (items.length) pb.writeObjects($(items));
    return "restored";
  }
  return "usage: save <dir> | set <text> | restore <dir> <count>";
}
