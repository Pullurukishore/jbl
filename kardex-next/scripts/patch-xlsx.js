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
  const prevPatchedStr = 'Yt("sheetViews",Yt("sheetView",(c["!freeze"]?\'<pane ySplit="\'+(c["!freeze"].ySplit||1)+\'" topLeftCell="\'+(c["!freeze"].topLeftCell||"A2")+\'" activePane="bottomLeft" state="frozen"/>\':(c["!views"]&&c["!views"][0]&&c["!views"][0].ySplit?\'<pane ySplit="\'+c["!views"][0].ySplit+\'" topLeftCell="\'+(c["!views"][0].topLeftCell||"A2")+\'" activePane="bottomLeft" state="frozen"/>\':null)),o),{})';
  const newStr = 'Yt("sheetViews",Yt("sheetView",(function(){var f=c["!freeze"]||(c["!views"]&&c["!views"][0]);if(!f)return null;var x=+f.xSplit||0,y=+f.ySplit||0;if(c["!freeze"]&&!x&&!y)y=1;if(!x&&!y)return null;var p=x&&y?"bottomRight":(x?"topRight":"bottomLeft");var col="",n=x;for(;n>=0;n=Math.floor(n/26)-1)col=String.fromCharCode(65+n%26)+col;var t=f.topLeftCell||(col+(y+1));return\'<pane\'+(x>0?\' xSplit="\'+x+\'"\':\'\')+(y>0?\' ySplit="\'+y+\'"\':\'\')+\' topLeftCell="\'+t+\'" activePane="\'+(f.activePane||p)+\'" state="frozen"/>\'})(),o),{})';

  if (code.includes(newStr)) {
    return;
  }
  const target = code.includes(prevPatchedStr) ? prevPatchedStr : (code.includes(oldStr) ? oldStr : null);
  if (target) {
    code = code.replace(target, newStr);
    fs.writeFileSync(file, code, 'utf8');
    console.log('[patch-xlsx] Patched freeze pane support in', path.basename(file));
  }
});
