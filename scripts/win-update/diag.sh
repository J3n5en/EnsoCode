set -e
mkdir -p fake/resources && cp /c/Windows/System32/whoami.exe fake/EnsoCode.exe && echo x > fake/resources/app.asar
npx electron-builder --win nsis --x64 --prepackaged fake --publish never -c.directories.output=dist-fake > /dev/null
CACHE=$(cygpath -u "$LOCALAPPDATA/electron-builder/Cache")
MAKE=$(find "$CACHE" -iname makensis.exe -path '*Bin*' | head -1)
PLUG=$(dirname "$(find "$CACHE" -iname nsis7z.dll | grep x86-unicode | head -1)")
SZ=$(find "$CACHE" -iname 7za.exe | head -1)
ls -la "$SZ"
SETUP=installers/dist-before/EnsoCode-Setup-99.0.1.exe
./$SETUP //S
node -e "
const fs=require('fs');const b=fs.readFileSync('$SETUP');
const i=b.indexOf(Buffer.from([0x37,0x7a,0xbc,0xaf,0x27,0x1c]));
const n=32+Number(b.readBigUInt64LE(i+12))+Number(b.readBigUInt64LE(i+20));
fs.writeFileSync('app.7z',b.subarray(i,i+n));console.log('7z at',i,'bytes',n);"
"$SZ" l app.7z | tail -2
"$SZ" l -slt app.7z | grep '^Method' | sort | uniq -c
"$SZ" l app.7z | sort -k4 -rn | head -12
echo "plugins: $PLUG"; ls "$PLUG"; find "$CACHE" -iname nsis7z.dll
export NSISDIR=$(cygpath -w "$(dirname "$(dirname "$MAKE")")")
"$MAKE" "-DARCHIVE=$(cygpath -w "$PWD/app.7z")" "-DPLUGINS=$(cygpath -w "$PLUG")" "-DSEVENZIP=$(cygpath -w "$SZ")" scripts/win-update/diag.nsi | tail -3
cd scripts/win-update
P=$(cygpath -u "$LOCALAPPDATA/Programs")
for i in 1 2 3; do
  rm -rf "$P/diag-move" "$P/diag-7za"
  ./diag.exe; echo "== round $i"; cat diag.txt
  sleep 3; taskkill //F //IM EnsoCode.exe //T > /dev/null || true
done
for f in enso-code/EnsoCode.exe diag-move diag-move/EnsoCode.exe diag-7za/EnsoCode.exe; do icacls "$(cygpath -w "$P/$f")"; done
