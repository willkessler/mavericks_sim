# Resample the DEM onto a big swell-aligned grid (for finding where the wave breaks)
import math, sys, numpy as np
from PIL import Image
LON0, LON1, LAT0, LAT1 = -122.535, -122.470, 37.470, 37.510
BEARING, CLAT, CLON, W, LZ, DX = float(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
a = np.array(Image.open('tools/mavericks_dem.tif')).astype(np.float64); H, Wp = a.shape
mE = (LON1 - LON0) / Wp * 111320 * math.cos(math.radians(37.49)); mN = (LAT1 - LAT0) / H * 110950
pyc = (LAT1 - CLAT) / (LAT1 - LAT0) * H; pxc = (CLON - LON0) / (LON1 - LON0) * Wp
b = math.radians(BEARING); p = (math.sin(b), math.cos(b)); R = (math.sin(b + math.pi/2), math.cos(b + math.pi/2))
NX, NZ = W // DX, LZ // DX
xs = -W/2 + (np.arange(NX)+.5)*DX; zs = -LZ/2 + (np.arange(NZ)+.5)*DX
X, Z = np.meshgrid(xs, zs)
E = X*R[0] - Z*p[0]; N = X*R[1] - Z*p[1]
col = np.clip(pxc + E/mE, 0, Wp-1.001); row = np.clip(pyc - N/mN, 0, H-1.001)
c0 = col.astype(int); r0 = row.astype(int); tc = col-c0; tr = row-r0
el = (a[r0,c0]*(1-tc)+a[r0,c0+1]*tc)*(1-tr)+(a[r0+1,c0]*(1-tc)+a[r0+1,c0+1]*tc)*tr
outside = (pxc + E/mE < 0) | (pxc + E/mE > Wp-1) | (pyc - N/mN < 0) | (pyc - N/mN > H-1)
d = (-el).astype(np.float32); d[outside] = 30
d.tofile('/tmp/big_depth.f32'); print(NX, NZ, d.min(), d.max(), 'land', int((d < 0.5).sum()))
