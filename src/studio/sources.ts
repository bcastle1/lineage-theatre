import type { Source } from "./model";
import { api } from "./model";
import { getSourceBlob, saveSourceFile } from "../lib/storage";
import { uploadMedia } from "./media-library";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { mediaFeedback, pagesForVisualReading, readPdfText, textFeedback } from "./source-policy.mjs";

export async function importSource(
  file: File,
  projectId: string,
  options: { id?: string; fromLibrary?: boolean; projectTitle?: string } = {},
): Promise<Source> {
  if (file.size > 100 * 1024 * 1024)
    throw new Error(`${file.name} exceeds the 100 MB limit.`);
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (
    ![
      "jpg",
      "jpeg",
      "png",
      "webp",
      "pdf",
      "docx",
      "txt",
      "md",
      "ged",
      "csv",
      "mp3",
      "wav",
      "m4a",
      "mp4",
      "mov",
      "webm",
      "ogg",
      "doc",
    ].includes(ext || "")
  )
    throw new Error(
      `${file.name}: use a photo, PDF, Word document, text, GEDCOM, audio, or video file.`,
    );
  const source: Source = {
    id: options.id || crypto.randomUUID(),
    name: file.name,
    type:
      (file.type !== "application/octet-stream" && file.type) ||
      ({
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        pdf: "application/pdf",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        doc: "application/msword",
        txt: "text/plain",
        md: "text/markdown",
        ged: "text/plain",
        csv: "text/csv",
        mp3: "audio/mpeg",
        wav: "audio/wav",
        m4a: "audio/mp4",
        ogg: "audio/ogg",
        mp4: "video/mp4",
        mov: "video/quicktime",
        webm: "video/webm",
      }[ext || ""] ??
        "application/octet-stream"),
    size: file.size,
  };
  try {
    if (["txt", "md", "ged", "csv"].includes(ext || "")) {
      source.text = await file.text();
      source.extraction = textFeedback(source.text);
    } else if (ext === "docx") {
      const mammoth = await import("mammoth");
      const result = await mammoth.extractRawText({
        arrayBuffer: await file.arrayBuffer(),
      });
      source.text = result.value;
      source.extraction = `${textFeedback(source.text, "Word text")}. Embedded pictures are not read; add them as photos with context.`;
      if (result.messages.length)
        source.extraction += ` The Word reader reported ${result.messages.length} warning${result.messages.length === 1 ? "" : "s"}; review the extracted text.`;
    } else if (ext === "pdf") {
      const pdf = await import("pdfjs-dist");
      pdf.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      const loading = pdf.getDocument({ data: await file.arrayBuffer() });
      try {
        const document = await loading.promise;
        Object.assign(source, await readPdfText(document));
      } finally {
        await loading.destroy();
      }
    } else if (ext === "doc") {
      if (file.size > 2_500_000)
        source.extraction =
          "Legacy Word file saved; convert to DOCX to read files over 2.5 MB";
      else {
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = () => reject(new Error("Document could not be read."));
          reader.readAsDataURL(file);
        });
        try {
          const result = await api<{ text: string }>("/api/document", { data });
          source.text = result.text;
          source.extraction = textFeedback(source.text, "Legacy Word text");
        } catch (e) {
          source.extraction =
            e instanceof Error
              ? e.message
              : "Legacy Word text could not be read; paste the text.";
        }
      }
    } else {
      source.extraction = mediaFeedback(source.type);
    }
  } catch {
    source.extraction =
      ext === "pdf"
        ? "PDF saved, but its text could not be read. Unlock protected PDFs or add a transcription for scans."
        : "File saved, but its text could not be read. Convert it to DOCX or plain text, or add the story details manually.";
  }
  if (!options.fromLibrary) await uploadMedia(file, source.id, { id: projectId, title: options.projectTitle || "Untitled family film" });
  await saveSourceFile(source.id, projectId, file);
  return source;
}
export async function imageData(blob: Blob): Promise<string> {
  const image = await createImageBitmap(blob);
  const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return canvas.toDataURL("image/jpeg", 0.88);
}

type StoryImage = {sourceId:string; dataUrl:string; page?:number};
// Stay within the existing 3.5 MB request envelope even with a full text archive.
const maxVisuals = 12, maxEncodedLength = 175_000;
function encodedPage(canvas: HTMLCanvasElement) {
  let candidate=canvas;
  while (true) {
    for (const quality of [0.85,0.7,0.55,0.4]) {
      const url = candidate.toDataURL("image/jpeg",quality);
      if (url.startsWith("data:image/jpeg;base64,") && url.length <= maxEncodedLength) return url;
    }
    if (Math.max(candidate.width,candidate.height)<=600) return null;
    const smaller=document.createElement("canvas");
    smaller.width=Math.max(1,Math.floor(candidate.width*0.75));
    smaller.height=Math.max(1,Math.floor(candidate.height*0.75));
    const context=smaller.getContext("2d");
    if (!context) return null;
    context.drawImage(candidate,0,0,smaller.width,smaller.height);
    candidate=smaller;
  }
}
async function originalSource(id:string, projectId:string, email:string) {
  const local = await getSourceBlob(id,projectId).catch(()=>null);
  if (local) return local;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const response = await fetch(`/api/media?action=file&owner=${encodeURIComponent(email)}&id=${encodeURIComponent(id)}`, {credentials:"same-origin"});
  return response.ok ? response.blob() : null;
}
export async function storyImages(sources:Source[],projectId:string,email:string):Promise<StoryImage[]> {
  const candidates = sources.filter(s=>s.type.startsWith("image/") || s.type === "application/pdf"
    && (!s.text?.trim() || /No extractable text|Could not read/i.test(s.extraction ?? "")));
  const results:StoryImage[] = [];
  for (const [index,source] of candidates.entries()) {
    if (results.length === maxVisuals) break;
    // Give later sources a slot before using the remaining slots for one PDF.
    const budget = Math.max(1, maxVisuals-results.length-(candidates.length-index-1));
    try {
      const blob = await originalSource(source.id,projectId,email);
      if (!blob) continue;
      const canvas = document.createElement("canvas");
      if (source.type.startsWith("image/")) {
        const image = await createImageBitmap(blob);
        try {
          const scale = Math.min(1,1600/Math.max(image.width,image.height));
          canvas.width=Math.max(1,Math.round(image.width*scale)); canvas.height=Math.max(1,Math.round(image.height*scale));
          const ctx=canvas.getContext("2d"); if (!ctx) continue;
          ctx.fillStyle="white"; ctx.fillRect(0,0,canvas.width,canvas.height); ctx.drawImage(image,0,0,canvas.width,canvas.height);
          const dataUrl = encodedPage(canvas);
          if (dataUrl) results.push({sourceId:source.id,dataUrl});
        } finally {image.close();}
        continue;
      }
      const pdf = await import("pdfjs-dist");
      pdf.GlobalWorkerOptions.workerSrc=pdfWorkerUrl;
      const task = pdf.getDocument({data:await blob.arrayBuffer()});
      try {
        const doc = await task.promise;
        for (const number of pagesForVisualReading(doc.numPages, source.text ?? "", budget)) {
          let page;
          try {
            page = await doc.getPage(number);
            const natural = page.getViewport({scale:1});
            const viewport = page.getViewport({scale:1600/Math.max(natural.width,natural.height)});
            canvas.width=Math.ceil(viewport.width); canvas.height=Math.ceil(viewport.height);
            await page.render({canvas,viewport}).promise;
            const dataUrl = encodedPage(canvas);
            if (dataUrl) results.push({sourceId:source.id,page:number,dataUrl});
          } catch { /* A damaged page does not discard later evidence. */ }
          finally {page?.cleanup();}
        }
      } finally {await task.destroy();}
    } catch { /* The server reports only pixels and text actually supplied. */ }
  }
  return results;
}
