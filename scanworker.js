// Barcode reading in the background, so the app's buttons and screen never freeze while the camera is open.
// Gets a camera picture (ImageBitmap, or grey pixels), answers with the barcode text or null.
importScripts("zxing.min.js");
const F = ZXing.BarcodeFormat;
const base = new Map();
base.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.CODE_128, F.EAN_13, F.EAN_8, F.QR_CODE, F.DATA_MATRIX, F.ITF]);
base.set(ZXing.DecodeHintType.ASSUME_GS1, true);
const hard = new Map(base);
hard.set(ZXing.DecodeHintType.TRY_HARDER, true);
const reader = new ZXing.MultiFormatReader();
let oc = null, ox = null;
postMessage({ ready: true, offscreen: typeof OffscreenCanvas !== "undefined" });
onmessage = e => {
  const { id, bmp, frame, crop, gray, w, h, tryHard } = e.data;
  let lum = gray, W = w, H = h;
  try {
    const pic = frame || bmp;
    if (pic) {
      // crop and shrink here, in the background: [x, y, width, height, targetWidth, targetHeight]
      const [sx, sy, sw, sh, tw, th] = crop || [0, 0, pic.displayWidth || pic.width, pic.displayHeight || pic.height, pic.displayWidth || pic.width, pic.displayHeight || pic.height];
      if (!oc) { oc = new OffscreenCanvas(tw, th); ox = oc.getContext("2d", { willReadFrequently: true }); }
      oc.width = tw; oc.height = th; ox.drawImage(pic, sx, sy, sw, sh, 0, 0, tw, th); pic.close();
      const d = ox.getImageData(0, 0, oc.width, oc.height).data; W = oc.width; H = oc.height;
      lum = new Uint8ClampedArray(W * H);
      for (let i = 0, j = 0; i < d.length; i += 4, j++) lum[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    }
    reader.setHints(tryHard ? hard : base);
    const res = reader.decodeWithState(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.RGBLuminanceSource(lum, W, H))));
    postMessage({ id, text: res.getText() });
  } catch (err) {
    postMessage({ id, text: null });
  } finally {
    try { reader.reset(); } catch (_) {}
  }
};
