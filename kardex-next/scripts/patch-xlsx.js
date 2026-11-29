const fs = require('fs');
const path = require('path');

const files = [
  path.join(__dirname, '..', 'node_modules', 'xlsx-js-style', 'dist', 'xlsx.bundle.js'),
  path.join(__dirname, '..', 'node_modules', 'xlsx-js-style', 'dist', 'xlsx.min.js')
];

files.forEach(file => {
  if (!fs.existsSync(file)) return;
  let code = fs.readFileSync(file, 'utf8');
  const oldStr = 'Yt("sheetViews",Yt("sheetView",null,o),{})';
  const newStr = 'Yt("sheetViews",Yt("sheetView",(c["!freeze"]?\'<pane ySplit="\'+(c["!freeze"].ySplit||1)+\'" topLeftCell="\'+(c["!freeze"].topLeftCell||"A2")+\'" activePane="bottomLeft" state="frozen"/>\':(c["!views"]&&c["!views"][0]&&c["!views"][0].ySplit?\'<pane ySplit="\'+c["!views"][0].ySplit+\'" topLeftCell="\'+(c["!views"][0].topLeftCell||"A2")+\'" activePane="bottomLeft" state="frozen"/>\':null)),o),{})';

  if (code.includes(oldStr)) {
    code = code.replace(oldStr, newStr);
    fs.writeFileSync(file, code, 'utf8');
    console.log('[patch-xlsx] Patched freeze pane support in', path.basename(file));
  }
});
