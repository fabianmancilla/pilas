/**
 * Sombreadores del vidrio (src/ui/glass.ts). WebGL2: `SCENE` pinta la luz del fondo; `GLASS`, una pieza de vidrio
 * (sombra, refracción, esmerilado, canto, reflejo del haz y, en una gota, su líquido); `FINAL`, el grano.
 * Medidas en px de CSS; el origen, arriba a la izquierda.
 */
export const VS=`#version 300 es
uniform vec2 R;uniform vec4 Q;out vec2 P;
void main(){vec2 v=vec2(gl_VertexID&1,gl_VertexID>>1);P=Q.xy+v*Q.zw;vec2 n=P/R*2.-1.;gl_Position=vec4(n.x,-n.y,0,1);}`;
/* Lo común: azar entero (sin diagonales en el grano), ruido y el único haz de luz. */
const CO=`#version 300 es
precision highp float;in vec2 P;out vec4 o;uniform vec2 R,L,Z;uniform float t,D,N;
/* azar entero (PCG): sin las diagonales que dejan los de punto flotante cuando el grano mide un píxel */
vec2 h2(vec2 p){uvec2 v=uvec2(ivec2(floor(p*16.)));v=v*1664525u+1013904223u;v.x+=v.y*1664525u;v.y+=v.x*1664525u;v^=v>>16u;v.x+=v.y*1664525u;v.y+=v.x*1664525u;v^=v>>16u;return vec2(v>>8u)/16777216.;}
float h1(vec2 p){return h2(p).x;}
float vn(vec2 p){vec2 i=floor(p),f=p-i;f=f*f*(3.-2.*f);return mix(mix(h1(i),h1(i+vec2(1,0)),f.x),mix(h1(i+vec2(0,1)),h1(i+1.),f.x),f.y);}
float gs(float x){return exp(-x*x);}
/* el único haz de luz: pasa por Z en diagonal y se apaga en degradado hacia los dos lados */
float hu(vec2 p){return dot(p-Z,vec2(.79,-.61))/900.;}
float haz(vec2 p){float u=hu(p)/.36;return exp(-u*u);}
/* tamaño de las partículas: 1 = el de la v6. El mínimo de .75/D evita que parpadeen al moverse */
const float TAM=.70;
/* polvo del vidrio: una mota por celda, quieta; solo cambia con la luz que la cruza */
float motes(vec2 p,float c,float dn,float s0,float s1,float sd){float ro_=sd*1.7+.5;p=mat2(cos(ro_),sin(ro_),-sin(ro_),cos(ro_))*p;p+=c*.9*(vec2(vn(p/(c*2.3)),vn(p/(c*2.3)+40.))-.5);vec2 i=floor(p/c),f=p-i*c;float r=h1(i+sd);if(r>dn)return 0.;vec2 j=h2(i+sd+7.3);
 vec2 q=c*(.16+.68*j)+min(c*.07,1.2)*vec2(sin(r*50.),cos(r*80.));float a=mix(s0,s1,j.x*j.x),w=.5/D+.3*a;
 return smoothstep(max((a+w)*TAM,.75/D),max(a-w,0.)*TAM,length(f-q))*(.6+.4*sin(r*90.));}
`;
export const SCENE=CO+`uniform vec3 k[8];uniform float ck,sy;
void main(){vec2 q=(P+vec2(0,sy*.12))/900.;
 vec3 c=mix(k[0],k[1],smoothstep(.0,.75,q.x*.3+q.y*.7));c=mix(c,k[2],smoothstep(.6,1.35,q.x*.35+q.y*.85));
 float u=hu(P),ray=haz(P),sh=(1.-ray)*mix(.34,.80,smoothstep(-.55,.75,u));
 c=mix(c,k[3],sh*.8);c=mix(c,min(k[0]*1.03,vec3(1)),ray*.36);
 /* los bordes del degradado toman un poco de color: cálido de un lado, frío del otro */
 c=mix(c,k[5],.20*ck*gs((u+.36)/.26));c=mix(c,k[4],.26*ck*gs((u-.38)/.28));
 /* manchas de color que pasan por detrás de la placa */
 vec2 a=q-vec2(1.02+.10*sin(t*.16),.70+.09*cos(t*.13)),b=q-vec2(.42+.13*cos(t*.11),.55+.1*sin(t*.15)),e=q-vec2(.98+.1*cos(t*.12),.16+.05*sin(t*.2));
 c=mix(c,k[4],.46*exp(-dot(a,a)*11.)*ck);c=mix(c,k[5],.34*exp(-dot(b,b)*12.)*ck);c=mix(c,k[6],.6*exp(-dot(e,e)*18.)*ck);
 c+=(1.-c)*ray*.085;
 o=vec4(c,1);}`;
export const GLASS=CO+`uniform sampler2D T;uniform vec4 B;uniform float r,X,A,ab,ro,be,rf,th,sa,ca,rk,ap,hv,id,ts,rl,lv,ag;uniform vec3 c[4],sc,cc,rp;uniform vec4 K;
float sd(vec2 p){vec2 q=abs(p)-B.zw+r;return length(max(q,0.))+min(max(q.x,q.y),0.)-r;}
vec2 gr(vec2 p){vec2 s=vec2(p.x<0.?-1.:1.,p.y<0.?-1.:1.),q=abs(p)-B.zw+r;return s*(max(q.x,q.y)<=0.?(q.x>q.y?vec2(1,0):vec2(0,1)):normalize(max(q,0.)+1e-4));}
vec2 ld;
/* sombra que cada pieza proyecta: 1 = la de la v7. Solo la de afuera; la que se ve a través del vidrio no cambia, para no ensuciar su color */
const float SOM=1.20;
float shd(vec2 p){float s=0.;for(int i=1;i<4;i++){float f=float(i)/3.,w=2.+th*.40*f;s+=(1.-smoothstep(-w,w,sd(p-ld*th*f)+w*.35))*(.52-.09*float(i));}return min(s,1.)*sa*ap;}
vec3 cau(vec2 p){vec2 q=p-ld*th*.95;vec2 u=q/B.zw;float f=pow(max(dot(gr(q),ld),0.),4.)*smoothstep(.5,.92,(u.x*ld.x+u.y*ld.y)/(abs(ld.x)+abs(ld.y)));if(f<.004)return vec3(0);float d=sd(q),z=3.+th*.13;
 vec3 e=(vec3(d)+z*vec3(1.1,1.7,2.3))/z;return exp(-e*e)*f*(.72+.28*sin(p.x*.045-p.y*.03+t*.9))*cc*ca*ap;}
vec3 bg(vec2 p,float l){return textureLod(T,vec2(p.x/R.x,1.-p.y/R.y),l).rgb;}
void main(){vec2 p=P-B.xy;float d=sd(p);ld=normalize(normalize(B.xy-L)+vec2(.3,.4));
 float s=min(shd(p)*SOM,1.);vec3 ex=cau(p),col=vec3(0);float cov=clamp(.5-d*D,0.,1.)*ap;
 if(cov>0.){
  float q=clamp(-d/be,0.,1.),sl=(1.-q)*(1.-q)*rl;vec2 g=gr(p);
  vec2 of=-g*sl*rf-p*.035*rl;vec2 v=P-rp.xy;float l=length(v)+.01,wv=l-rp.z*430.;of+=v/l*sin(wv*.085)*exp(-wv*wv/2600.)*exp(-rp.z*2.4)*13.;
  /* ocho muestras: cada una un color del espectro y un punto del esmerilado */
  float rr=ro*mix(1.7,.4,X),j=h2(floor(P*D)+id*vec2(57,113)).y,lo=log2(max(rr*D*.75,1.));vec3 tr=vec3(0),ws=vec3(0);
  for(int i=0;i<8;i++){float f=(float(i)+.5)/8.,a=2.4*float(i)+j*6.283,ra=sqrt((float((i*3)%8)+.5)/8.)*rr;
   vec3 w=clamp(1.6-abs(f*4.-vec3(1,2,3)),0.,1.);tr+=bg(P+of*(1.+(f-.5)*.6)+vec2(cos(a),sin(a))*ra,lo)*w;ws+=w;}
  tr/=ws;vec2 pr=p+of;tr=mix(tr,sc,shd(pr)*ts)+cau(pr)*.7;
  vec2 uv=clamp(p/B.zw*.5+.5,0.,1.);uv+=.07*sin(t*.35+uv.yx*3.+id);uv=clamp(uv,0.,1.);
  vec3 tc=mix((c[0]+c[1]+c[2]+c[3])*.25,mix(mix(c[0],c[1],uv.x),mix(c[2],c[3],uv.x),uv.y),mix(.25,1.,rl));
  float a=min(A*mix(1.5,.38,X)*1.12,.97)*mix(mix(1.,.42,rl),1.,smoothstep(0.,1.,q));
  col=mix(tr*mix(vec3(1),tc*1.1,ab),tc,a);
  /* reflejo del mismo haz: en la cara, tenue; en el canto, fuerte */
  float e=haz(P+g*sl*260.);
  /* el polvo del vidrio corta el haz y lo dispersa; cada mota brilla solo con la luz que la cruza */
  float dg=h1(floor(P*D)+id*vec2(57,113)),nu=vn(p/85.+id),pol=mix(1.,(.35+1.3*dg)*(.4+1.2*nu),N*.9);
  col+=e*pol*(.08*(1.-.92*ab)+.40*sl)*rk*(1.-.35*col);
  float md=motes(p+id*31.,6.5,N*mix(.15,.9,nu),.26,.58,5.)+.8*motes(p+id*17.,15.,N*.6,.35,.8,11.);
  col=mix(col,vec3(1),min(.9,md*(.10+.95*e+.35*sl)*rk*(1.-.55*ab)));
  float li=dot(g,-ld),ln=smoothstep(1.5,.2,abs(d+1.)),in2=exp(-(d+be*.6)*(d+be*.6)/11.);
  float an=atan(g.y,g.x)/6.283;vec3 ir=.5+.5*cos(6.283*(vec3(0,.33,.67)+an*2.+t*.05+dot(P,vec2(.002,.003))));
  /* lo plano se dibuja con un filo fino, no con volumen (en claro; de noche ya lo da el canto) */
  col=mix(col,sc,smoothstep(1.3,.3,abs(d+.6))*.62*(1.-.75*rl)*(1.-ab)*smoothstep(.15,.4,dot(sc,vec3(.33))));
  col=mix(col,mix(vec3(1),ir,.3),ln*min(1.,rk*(mix(.12,.26,rl)+.14*(1.-smoothstep(.15,.4,dot(sc,vec3(.33))))*(1.-rl)+.14*ab*(1.-rl)+rl*(.75*pow(max(li,0.),2.5)+.85*pow(max(-li,0.),4.)))));
  col+=in2*rl*rk*(.10*max(li,0.)+.26*pow(max(-li,0.),3.))*mix(vec3(1),ir,.4);
  /* esmerilado: granos que prenden y se apagan cuando la luz se mueve */
  vec2 gi=floor(P*D);float gh=h1(gi+id);col+=pow(max(.5+.5*cos(gh*97.+dot(P-L,vec2(.021,.017))),1e-4),30.)*step(.66,h1(gi*1.7+3.))*N*.2*(.35+1.3*e)*rk*(1.-.5*ab);
  col+=(dg-.5)*.13*N;
   /* gota: luz líquida dentro de una cuenta de vidrio. lv = cuánto lleva (0 a 1), ag = qué tanto se mueve */
  if(lv>=0.){vec2 n=p/B.z;float rn=length(n),aa=1.3/(B.z*D),y=-n.y,h=(lv*2.-1.)*.80,tt=t+id*1.7,am=(.015+.055*ag)*smoothstep(0.,.12,lv)*smoothstep(1.,.88,lv);
   float s1=h+am*(sin(n.x*2.6+tt*1.7)+.35*sin(n.x*4.6-tt*1.3))-y,s2=h+.05+am*1.5*sin(n.x*2.3-tt*1.4+2.1)-y;
   float dn=smoothstep(.83,.83-2.*aa,rn),m1=smoothstep(-aa,aa,s1)*dn,m2=smoothstep(-aa,aa,s2)*dn,sf=s1/(1.05*aa);
   vec3 lq=mix(c[0],mix(c[1],c[2],smoothstep(.3,1.5,s1)),smoothstep(0.,.42,s1));
   vec2 o1=n-vec2(.40*cos(tt*1.1),.36*sin(tt*1.1));lq+=exp(-dot(o1,o1)*6.)*(.08+.24*ag);
   col=mix(col,c[3],m2*.55);col=mix(col,lq,m1*.94);col+=exp(-sf*sf)*dn*.24;
   vec2 sp=n+ld*.50;col+=exp(-dot(sp,sp)*34.)*.42+rn*rn*rn*rn*max(dot(n,ld),0.)*.20;}
 col*=1.+.07*hv;
 }
 float kk=clamp((P.y-K.y)/14.,0.,1.)*clamp((K.w-P.y)/26.,0.,1.)*step(K.x,P.x)*step(P.x,K.z);
 o=vec4(col*cov+(sc*s+ex)*(1.-cov),cov+(1.-cov)*s)*kk;}`;
export const FINAL=CO+`uniform sampler2D T;void main(){vec3 c=texture(T,vec2(P.x/R.x,1.-P.y/R.y)).rgb;
 vec2 g=floor(P*min(D,2.));c+=(h2(g.yx+vec2(911,383)).y-.5)*.14*N;o=vec4(c,1);}`;
