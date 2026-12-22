import {createWorker} from "tesseract.js";
import eng from "@tesseract.js-data/eng";
import {imageSize} from "image-size";

// Isolated process. No credentials, URLs, disk cache or external OCR service.
const parts=[];
for await(const chunk of process.stdin) parts.push(chunk);
const input=Buffer.concat(parts);
const {width,height,type}=imageSize(input);
if(!["png","jpg"].includes(type)||!width||!height||width*height>6000000||Math.max(width,height)>5000) process.exit(2);
const w=await createWorker("eng",1,{langPath:eng.langPath+"_best_int",cacheMethod:"none",errorHandler:()=>process.exit(2)});
try{
 const result=await w.recognize(input);
 let text=result.data.text;
 if(type==="jpg"&&width<600&&height>90&&height*width<900000&&/TRANSFERENCIA BANCARIA NACIONAL/i.test(text)){
  const {header}=await import("./usa-header.js");
  text+="\n"+(await w.recognize(header(input))).data.text;
 }
 process.stdout.write(JSON.stringify(text.slice(0,5000)));
}finally{await w.terminate()}
