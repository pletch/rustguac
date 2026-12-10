const fs=require('fs'),vm=require('vm');
const ctx={console,Math,Infinity,Float64Array,Float32Array,Uint8Array,Array,Object,JSON,String};
vm.createContext(ctx); vm.runInContext(fs.readFileSync('probe.js','utf8'),ctx);
const W=64,H=32,Y=new Uint8Array(W*H),U=new Uint8Array(W*H/4),V=new Uint8Array(W*H/4);
let s=1;const rnd=()=>{s=(s*1103515245+12345)&0x7fffffff;return s&255};
Y.forEach((_,i)=>Y[i]=rnd());U.forEach((_,i)=>{U[i]=rnd();V[i]=rnd()});
const truth={w:W,h:H,Y:(x,y)=>Y[y*W+x],U:(x,y)=>U[(y>>1)*(W/2)+(x>>1)],V:(x,y)=>V[(y>>1)*(W/2)+(x>>1)]};
function mk(clamp,q){const d=new Float32Array(W*H*4);for(let y=0;y<H;y++)for(let x=0;x<W;x++){const i=y*W+x,yy=truth.Y(x,y)/255,u=truth.U(x,y)/255-.5,v=truth.V(x,y)/255-.5;
 let c=[yy+1.5748*v,yy-.1873*u-.4681*v,yy+1.8556*u];if(clamp)c=c.map(t=>Math.min(1,Math.max(0,t)));if(q)c=c.map(t=>Math.round(t*255)/255);d.set([...c,1],i*4)}return{w:W,h:H,data:d}}
for(const [n,c,q] of [['unclamped',0,0],['clamped',1,0],['clamped+rgba8',1,1]]) console.log(n, JSON.stringify(ctx.analyse(truth,mk(c,q))));
