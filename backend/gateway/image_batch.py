"""Bounded archive import and PNG normalization. Never extract member paths."""
import base64
import io
import math
import os
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import zipfile
from pathlib import Path, PurePosixPath
from PIL import Image, ImageOps

MAX_ARCHIVE = 1024 * 1024 * 1024
MAX_EXPANDED = 4 * 1024 * 1024 * 1024
MAX_BATCH = 1000
MAX_ENTRIES = 10000
MAX_SOURCE = 64 * 1024 * 1024
MAX_PNG = 5 * 1024 * 1024
MAX_SOURCE_PIXELS = 64_000_000
# Pure raster decoders; do not invoke external renderers (e.g. Ghostscript).
RASTER_FORMATS = ("PNG","JPEG","WEBP","AVIF","GIF","BMP","DIB","TIFF","ICO","ICNS",
                  "JPEG2000","TGA","PSD","PPM","QOI","PCX","DDS","SGI","CUR","HEIF")

def member_name(name):
    parts = PurePosixPath(name.replace(chr(92), "/")).parts
    if (not parts or any(p.startswith(".") or p == "__MACOSX" or ":" in p or p == "/" for p in parts)
        or parts[-1].lower() == "thumbs.db" or name.startswith("@") or any(ord(c)<32 for c in name)):
        return None
    return parts[-1]

def normalize(raw):
    if not 0 < len(raw) <= MAX_SOURCE:
        return None
    try:
        Image.init()
        formats = [f for f in RASTER_FORMATS if f in Image.OPEN]
        with Image.open(io.BytesIO(raw), formats=formats) as source:
            if source.width * source.height > MAX_SOURCE_PIXELS:
                return None
            source.seek(0)
            source.load()
            image = ImageOps.exif_transpose(source)
            image = image.convert("RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB")
            # Pixels already contain orientation and alpha; discard arbitrary EXIF/ICC blobs.
            image.info.clear()
            if image.width * image.height > 16_000_000:
                scale = (16_000_000 / (image.width * image.height)) ** .5
                image.thumbnail((max(1,int(image.width*scale)),max(1,int(image.height*scale))),Image.Resampling.LANCZOS)
            while True:
                out=io.BytesIO()
                image.save(out,"PNG",compress_level=6)
                if out.tell() <= MAX_PNG:
                    return out.getvalue(),image.width,image.height
                scale=min(.9,(MAX_PNG/out.tell())**.5*.94)
                image=image.resize((max(1,int(image.width*scale)),max(1,int(image.height*scale))),Image.Resampling.LANCZOS)
    except (ValueError,OSError,RuntimeError,NotImplementedError,Image.DecompressionBombError):
        return None

def bounded_command(args, limit, timeout):
    # No shell, no stdin, no extraction to disk, bounded stdout and runtime.
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,
                          creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)) as proc:
        timer=threading.Timer(timeout,proc.kill)
        timer.start()
        try:
            data=proc.stdout.read(limit+1)
            if len(data)>limit:
                proc.kill()
                raise ValueError("Archive member exceeds declared size")
            if proc.wait()!=0:
                raise ValueError("Archive is corrupt, encrypted or unsupported")
            return data
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()
                proc.wait()

def seven_zip_entries(path):
    exe=shutil.which("7z") or shutil.which("7zz") or shutil.which("7za")
    if os.name=="nt":
        scoop=Path.home()/"scoop/apps/7zip/current/7z.exe"
        installed=Path(os.environ.get("ProgramFiles",r"C:\Program Files"))/"7-Zip/7z.exe"
        exe=next((str(p) for p in (installed,scoop) if p.is_file()),exe)
    if not exe:
        raise ValueError("7Z/RAR support requires 7-Zip on the server")
    deadline=time.monotonic()+600
    password="-p__mikuchin_no_password__"
    text=bounded_command([exe,"l","-slt","-ba","-sccUTF-8",password,"--",str(path)],8*1024*1024,60).decode("utf8")
    entries=[]
    for record in text.replace(chr(13),"").split(chr(10)*2):
        if not record.strip(): continue
        fields={}
        for line in record.splitlines():
            key,sep,value=line.partition(" = ")
            if not sep or key in fields:
                raise ValueError("Invalid archive member metadata")
            fields[key]=value
        name=fields.get("Path")
        if name is None: raise ValueError("Missing archive member path")
        size=int(fields.get("Size","0"))
        if size<0: raise ValueError("Invalid archive member size")
        regular=(fields.get("Folder")!="+" and not fields.get("Attributes","").startswith("D")
                 and fields.get("Encrypted")!="+" and not fields.get("Symbolic Link")
                 and not fields.get("Hard Link") and not fields.get("Alternate Stream"))
        entries.append((name,size,regular))
    if len(entries)>MAX_ENTRIES or sum(s for _,s,_ in entries)>MAX_EXPANDED:
        raise ValueError("Archive expansion limit exceeded")
    # A repeated name cannot be addressed unambiguously using the CLI.
    from collections import Counter
    counts=Counter(n for n,_,_ in entries)
    for name,size,regular in entries:
        if not regular or counts[name]!=1 or not member_name(name) or not 0<size<=MAX_SOURCE:
            yield name,size,None
            continue
        remaining=deadline-time.monotonic()
        if remaining<=0: raise ValueError("Archive decoding time limit exceeded")
        raw=bounded_command([exe,"x","-so","-spd","-sccUTF-8",password,"--",str(path),name],size,min(remaining,60))
        if len(raw)!=size: raise ValueError("Incomplete archive member")
        yield name,size,raw

def zip_entries(path):
    with zipfile.ZipFile(path) as archive:
        entries=archive.infolist()
        if len(entries)>MAX_ENTRIES or sum(e.file_size for e in entries)>MAX_EXPANDED:
            raise ValueError("Archive expansion limit exceeded")
        for entry in entries:
            name=entry.filename
            if (entry.is_dir() or not member_name(name) or entry.flag_bits&1
                or (entry.external_attr>>16)&0o170000==0o120000 or not 0<entry.file_size<=MAX_SOURCE):
                yield name,entry.file_size,None
                continue
            try:
                with archive.open(entry) as member:
                    raw=member.read(MAX_SOURCE+1)
                yield name,entry.file_size,raw
            except (OSError,RuntimeError,NotImplementedError,zipfile.BadZipFile):
                yield name,entry.file_size,None

def tar_entries(path):
    with tarfile.open(path,mode="r|*") as archive:
        count=total=0
        for entry in archive:
            count+=1
            total+=entry.size
            if count>MAX_ENTRIES or total>MAX_EXPANDED:
                raise ValueError("Archive expansion limit exceeded")
            raw=None
            if entry.isfile() and member_name(entry.name) and 0<entry.size<=MAX_SOURCE:
                with archive.extractfile(entry) as f:
                    raw=f.read(MAX_SOURCE+1)
            yield entry.name,entry.size,raw

def import_archive(jobs, stream, size, *, kind=None):
    if not 0 < size <= MAX_ARCHIVE:
        raise ValueError("Archive must be at most 1 GiB")
    with tempfile.TemporaryDirectory(prefix="mk-image-batch-") as directory:
        path=Path(directory)/"upload.archive"
        remaining=size
        with path.open("wb") as tmp:
            while remaining:
                chunk=stream.read(min(remaining,1024*1024))
                if not chunk: raise ValueError("Incomplete archive upload")
                tmp.write(chunk)
                remaining-=len(chunk)
        with path.open("rb") as tmp: magic=tmp.read(8)
        if kind=="zip" or zipfile.is_zipfile(path):
            entries=zip_entries(path)
        elif magic.startswith((bytes.fromhex("377abcaf271c"),b"Rar!")):
            entries=seven_zip_entries(path)
        else:
            entries=tar_entries(path)
        assets=[]
        skipped=0
        for name,_,raw in entries:
            filename=member_name(name)
            normalized=normalize(raw) if raw is not None and filename else None
            if not normalized:
                skipped+=1
                continue
            data,w,h=normalized
            if len(assets)>=MAX_BATCH:
                raise ValueError("Archive contains more than 1000 valid images")
            ident=jobs._store_ref("data:image/png;base64,"+base64.b64encode(data).decode("ascii"))
            assets.append({"id":ident,"name":filename[:120],"w":w,"h":h})
        if not assets: raise ValueError("Archive contains no decodable raster images")
        return {"assets":assets,"count":len(assets),"skipped":skipped}

def import_zip(jobs,stream,size):
    return import_archive(jobs,stream,size,kind="zip")

def first_size(w,h,edge):
    long=max(w,h)
    return "x".join(str(math.floor(side*edge/long/32+.5)*32) for side in (w,h))
