import jpeg from "jpeg-js";
// Enlarge only the small transfer header, inside the isolated OCR worker.
export function header(input){
 const {width:w,height:h,data}=jpeg.decode(input,{maxResolutionInMP:1,maxMemoryUsageInMB:32});
 const width=w*4,height=Math.min(90,h)*4,out=Buffer.alloc(width*height*4,255);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const a=Math.max(0,x/4-.375),b=Math.max(0,y/4-.375),i=Math.floor(a),j=Math.floor(b);
  const u=a-i,v=b-j;
  for(let c=0;c<3;c++){
   const row=r=>data[(r*w+i)*4+c]*(1-u)+data[(r*w+Math.min(i+1,w-1))*4+c]*u;
   out[(y*width+x)*4+c]=Math.round(row(j)*(1-v)+row(Math.min(j+1,h-1))*v);
  }
 }
 return jpeg.encode({width,height,data:out},92).data;
}
