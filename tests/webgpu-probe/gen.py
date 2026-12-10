import random, sys
W,H,N=1280,720,4
random.seed(7)
ext=[0,1,16,128,235,254,255]
f=open('calib.yuv','wb')
for n in range(N):
    Y=bytearray(W*H); U=bytearray(W*H//4); V=bytearray(W*H//4)
    for by in range(0,H,16):
        for bx in range(0,W,16):
            pick=lambda: random.choice(ext) if random.random()<0.6 else random.randrange(256)
            y,u,v=pick(),pick(),pick()
            for yy in range(by,by+16):
                for xx in range(bx,bx+16):
                    Y[yy*W+xx]=y if random.random()<0.97 else random.randrange(256)
            for yy in range(by//2,by//2+8):
                for xx in range(bx//2,bx//2+8):
                    U[yy*(W//2)+xx]=u; V[yy*(W//2)+xx]=v
    f.write(Y);f.write(U);f.write(V)
