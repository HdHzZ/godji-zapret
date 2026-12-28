const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const sizes = [16, 24, 32, 48, 64, 128, 256];

function makeIco(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [index, png] of images.entries()) {
    const entry = 6 + 16 * index;
    const size = sizes[index] % 256;
    header.writeUInt8(size, entry);
    header.writeUInt8(size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...images]);
}

async function renderIcon() {
  const {app, BrowserWindow} = require('electron');
  await app.whenReady();
  const window = new BrowserWindow({show: false});
  await window.loadURL('about:blank');
  const mark = fs.readFileSync(path.join(root, 'src/renderer/brand/godji-mark.svg')).toString('base64');
  const images = await window.webContents.executeJavaScript(`(async () => {
    const mark = new Image();
    mark.src = 'data:image/svg+xml;base64,${mark}';
    await mark.decode();
    return ${JSON.stringify(sizes)}.map(size => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.scale(size / 256, size / 256);
      const tile = ctx.createLinearGradient(0, 0, 256, 256);
      tile.addColorStop(0, '#1b2342');
      tile.addColorStop(1, '#080c17');
      ctx.fillStyle = tile;
      ctx.beginPath();
      ctx.roundRect(6, 6, 244, 244, 54);
      ctx.fill();
      ctx.strokeStyle = '#5b6894';
      ctx.lineWidth = 5;
      ctx.stroke();
      ctx.drawImage(mark, 17, 17, 222, 222);
      return canvas.toDataURL('image/png').split(',')[1];
    });
  })()`);
  const file = path.join(root, 'assets/icon.ico');
  fs.writeFileSync(file, makeIco(images.map(image => Buffer.from(image, 'base64'))));
  const badges = await window.webContents.executeJavaScript(`(async () => {
    const mark = new Image();
    mark.src = 'data:image/svg+xml;base64,${mark}';
    await mark.decode();
    const output = {};
    for (const [state, color] of Object.entries({off:'#96a0b6',on:'#91b7ff',error:'#ffb86b'})) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const context = canvas.getContext('2d');
      context.drawImage(mark, -2, -2, 31, 31);
      context.fillStyle = '#080c17';
      context.beginPath();
      context.arc(24, 24, 7, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = color;
      context.beginPath();
      context.arc(24, 24, 4.5, 0, Math.PI * 2);
      context.fill();
      output[state] = canvas.toDataURL('image/png').split(',')[1];
    }
    return output;
  })()`);
  for (const [state, png] of Object.entries(badges)) {
    fs.writeFileSync(path.join(root, 'src/renderer/brand', `tray-${state}.png`), Buffer.from(png, 'base64'));
  }
  console.log('Иконка GODJI создана:', file);
  app.quit();
}

if (process.versions.electron) {
  renderIcon().catch(error => {
    console.error(error.message);
    require('electron').app.exit(1);
  });
} else {
  const executable = require('electron');
  const result = require('node:child_process').spawnSync(executable, [__filename], {stdio: 'inherit', windowsHide: true});
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
