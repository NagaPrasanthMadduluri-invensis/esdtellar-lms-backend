import { jpeg, pngHeader } from '../../../../../test/fixtures/media-files';
import { imageInfo, SENDABLE } from './image-info';

describe('picture headers', () => {
  it('reads the declared size of PNG, GIF, WebP and BMP headers', () => {
    expect(imageInfo(pngHeader(640, 480))).toEqual({ format: 'png', width: 640, height: 480 });
    const gif = Buffer.from('GIF89a\x20\x03\x58\x02\x00\x00\x00', 'latin1');
    expect(imageInfo(gif)).toEqual({ format: 'gif', width: 800, height: 600 });
    // WebP extended (VP8X): width-1 and height-1 as 24-bit little endian at 24 / 27.
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBPVP8X', 8, 'ascii');
    webp.writeUIntLE(1023, 24, 3);
    webp.writeUIntLE(767, 27, 3);
    expect(imageInfo(webp)).toEqual({ format: 'webp', width: 1024, height: 768 });
    const bmp = Buffer.alloc(30);
    bmp.write('BM', 0, 'ascii');
    bmp.writeInt32LE(300, 18);
    bmp.writeInt32LE(-200, 22);
    expect(imageInfo(bmp)).toEqual({ format: 'bmp', width: 300, height: 200 });
  });

  it('reads a real JPEG frame header', () => {
    const j = jpeg(320, 200);
    if (!j) return; // @napi-rs/canvas not installed here
    expect(imageInfo(j)).toEqual({ format: 'jpeg', width: 320, height: 200 });
  });

  it('recognises formats the model cannot take, and refuses what is not a picture', () => {
    expect(imageInfo(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'))?.format).toBe('svg');
    expect(imageInfo(Buffer.from('II*\0rest', 'latin1'))?.format).toBe('tiff');
    expect(imageInfo(Buffer.from('not a picture at all'))).toBeNull();
    expect(imageInfo(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull(); // a JPEG cut short: no frame header
    expect(Object.keys(SENDABLE).sort()).toEqual(['gif', 'jpeg', 'png', 'webp']);
  });
});
