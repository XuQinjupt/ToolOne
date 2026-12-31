import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { crc32 } from 'node:zlib';
import './setup.mjs';
const { sanitizeImage } = await import('../images.mjs');
const fromBlock = b => Buffer.from(b.data, 'base64');
const pixels = {create:{width:12,height:8,channels:4,background:{r:60,g:90,b:180,alpha:0}}};
const marker = 'Synthetic-Photo-Author-For-Test';
test('19 小 PNG 去文字、透明 GIF 不转成不透明 JPEG',async()=>{
  const png = await sharp(pixels).png().toBuffer();
  const chunk = Buffer.from('tEXtAuthor\0' + marker), size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(chunk.length-4); crc.writeUInt32BE(crc32(chunk));
  const input = Buffer.concat([png.subarray(0,-12),size,chunk,crc,png.subarray(-12)]);
  const original = Buffer.from(input);
  const safe = await sanitizeImage(input);
  assert.deepEqual(input,original); assert.equal(safe.privacy.metadataCleared,true);
  assert.equal(fromBlock(safe.block).includes(Buffer.from(marker)),false);
  const gif = await sharp(pixels).gif().toBuffer();
  const converted = await sanitizeImage(gif);
  assert.equal(converted.block.mimeType,'image/png');
  assert.ok((await sharp(fromBlock(converted.block)).metadata()).hasAlpha);
});
test('19 EXIF 方向 1–8、作者、GPS 和 WebP XMP 元数据清理',async()=>{
  const rgb = Buffer.alloc(48*32*3);
  for (let i=0;i<48*32;i++) {
    rgb[i*3] = i%48<24?230:20;
    rgb[i*3+1] = i<48*16?230:20;
  }
  const quadrants = ['ABCD','BADC','DCBA','CDAB','ACBD','CADB','DBCA','BDAC'];
  for (let orientation=1;orientation<=8;orientation++) {
    const photo=await sharp(rgb,{raw:{width:48,height:32,channels:3}}).jpeg({quality:95})
      .withExif({IFD0:{Artist:marker},IFD3:{GPSLatitudeRef:'N',GPSLatitude:'1/1 2/1 3/1'}})
      .withMetadata({orientation}).toBuffer();
    const before=await sharp(photo).metadata();
    assert.equal(before.orientation,orientation); assert.ok(before.exif);
    const {block}=await sanitizeImage(photo);
    const data=fromBlock(block), meta=await sharp(data).metadata();
    assert.ok(!meta.exif && !meta.orientation && !data.includes(Buffer.from(marker)));
    assert.deepEqual([meta.width,meta.height],orientation>=5?[32,48]:[48,32]);
    const bytes=await sharp(data).raw().toBuffer();
    const corners=[];
    for (const y of [3,meta.height-4]) for(const x of [3,meta.width-4]){
      const i=3*(y*meta.width+x);
      corners.push('ABCD'[(bytes[i]<100?1:0)+(bytes[i+1]<100?2:0)]);
    }
    assert.equal(corners.join(''),quadrants[orientation-1]);
  }
  const webp=await sharp(pixels).webp().withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">'+marker+'</x:xmpmeta>').toBuffer();
  assert.ok(webp.includes(Buffer.from(marker)));
  assert.ok(!fromBlock((await sanitizeImage(webp)).block).includes(Buffer.from(marker)));
});
test('19 坏图、超时及取消不能降级发送原图，后续转换可用',async()=>{
  const image = await sharp(pixels).png().toBuffer();
  await assert.rejects(sanitizeImage(image.subarray(0,9)),{code:'IMAGE_INVALID'});
  await assert.rejects(sanitizeImage(image,{timeout:1}),{code:'IMAGE_SANITIZE_FAILED'});
  const control = new AbortController();
  const pending = sanitizeImage(image,{signal:control.signal});
  control.abort();
  await assert.rejects(pending,{code:'IMAGE_SANITIZE_FAILED'});
  assert.equal((await sanitizeImage(image)).block.type,'image');
});
