/* Draws the characters with transparent backgrounds: `bun design/characters/draw.ts [name...]`.
   Every body goes to gallery/ (open gallery/index.html to see them live). Tibo's and Tometo's
   avatars also go to the app, in web/src/assets/characters/. */
import { draw, FORMS, type Form, LOOKS } from "./characters";
import { bytes, png } from "./image";
import { relief } from "./relief";

const IN_APP = ["tibo", "tometo"];
const APP_ASSETS = `${import.meta.dir}/../../web/src/assets/characters`;

async function save(name: string, form: Form) {
  const { who, colors } = LOOKS[name];
  const picture = relief(draw(who, form, colors), 640, { bloom: 0.2, shadow: 0.3 });
  const image = new Bun.Image(png(picture.w, picture.h, bytes(picture)));
  if (form === "avatar")
    await Bun.write(`${APP_ASSETS}/${name}.webp`, await image.resize(224).webp({ quality: 88 }).bytes());
  else await Bun.write(`${import.meta.dir}/gallery/${name}-${form}.webp`, await image.webp({ quality: 90 }).bytes());
}

const names = Bun.argv.slice(2);
for (const name of names.length ? names : Object.keys(LOOKS))
  for (const form of Object.keys(FORMS) as Form[])
    if (form !== "avatar" || IN_APP.includes(name)) await save(name, form);

await Bun.build({
  entrypoints: [`${import.meta.dir}/faces.ts`],
  outdir: `${import.meta.dir}/gallery`,
  format: "iife",
  banner: "// biome-ignore-all format: built by draw.ts from web/src/lib/character-faces.ts",
});
