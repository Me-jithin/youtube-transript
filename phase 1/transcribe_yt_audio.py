# ============================================================
# transcribe_yt_audio.py
#
# STEP 2: Stream YouTube audio directly into RAM and transcribe it
#         using faster-whisper (no audio file is saved to disk).
#
# This script uses an embedded DNS-over-HTTPS resolver to bypass
# local DNS blocks on *.googlevideo.com domains.
#
# Requirements:
#   pip install yt-dlp numpy faster-whisper
#   Also requires 'ffmpeg' installed on your system path.
#
# Usage:
#   python transcribe_yt_audio.py <youtube_url_or_video_id>
# ============================================================

import sys
import re
import time
import socket
import urllib.request
import json
import subprocess
import numpy as np
import yt_dlp
from faster_whisper import WhisperModel

# Configure terminal output encoding to handle international characters gracefully
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')

# ── DNS-OVER-HTTPS BYPASS ────────────────────────────────────
# Cache for resolved domains to avoid repeated queries
dns_cache = {}
original_getaddrinfo = socket.getaddrinfo

def custom_getaddrinfo(host, family=0, type=0, proto=0, flags=0):
    """
    Overrides the system DNS resolver for *.googlevideo.com domains
    by querying Cloudflare DNS-over-HTTPS (DoH) to bypass local DNS blocks.
    """
    if 'googlevideo.com' in host:
        if host not in dns_cache:
            try:
                # Query Cloudflare DoH (using direct IP 1.1.1.1)
                url = f"https://1.1.1.1/dns-query?name={host}"
                req = urllib.request.Request(url, headers={'Accept': 'application/dns-json'})
                with urllib.request.urlopen(req, timeout=3) as res:
                    data = json.loads(res.read().decode('utf-8'))
                    ips = []
                    if 'Answer' in data:
                        for ans in data['Answer']:
                            if ans.get('type') == 1: # A record (IPv4)
                                ips.append(ans.get('data'))
                    if ips:
                        dns_cache[host] = ips
            except Exception:
                pass # Fall through to original resolver if DoH fails
        
        if host in dns_cache:
            resolved_ip = dns_cache[host][0]
            return original_getaddrinfo(resolved_ip, family, type, proto, flags)
            
    return original_getaddrinfo(host, family, type, proto, flags)

# Apply global override
socket.getaddrinfo = custom_getaddrinfo
# ─────────────────────────────────────────────────────────────

def extract_video_id(url):
    """
    Extracts the 11-character video ID from a YouTube link.
    """
    match = re.search(r"(?:v=|youtu\.be/|shorts/)([A-Za-z0-9_-]{11})", url)
    if match:
        return match.group(1)
    else:
        return url.strip()

def stream_audio_to_ram(video_url):
    """
    Downloads audio from YouTube and decodes it directly into RAM.
    Bypasses local DNS blocks and pipe issues.
    """
    print("[INFO] Extracting audio stream URL using yt-dlp...")
    
    ydl_opts = {
        'format': 'bestaudio/best',
        'quiet': True,
        'no_warnings': True,
    }
    
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(video_url, download=False)
            stream_url = info['url']
    except Exception as e:
        raise Exception(f"Failed to extract stream URL via yt-dlp: {e}")

    print("[INFO] Downloading audio stream into memory (bypassing DNS blocks)...")
    try:
        req = urllib.request.Request(stream_url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req, timeout=15) as response:
            audio_bytes = response.read()
    except Exception as e:
        raise Exception(f"Failed to download audio stream: {e}")

    print(f"[SUCCESS] Downloaded {len(audio_bytes) / (1024 * 1024):.2f} MB of compressed audio directly into RAM.")
    
    print("[INFO] Decoding audio stream using FFmpeg...")
    # ffmpeg reads raw bytes from stdin, converts to 16kHz mono float32, and writes to stdout
    ffmpeg_cmd = [
        "ffmpeg",
        "-i", "pipe:0",
        "-f", "f32le",
        "-acodec", "pcm_f32le",
        "-ar", "16000",
        "-ac", "1",
        "pipe:1",
        "-loglevel", "quiet"
    ]

    try:
        ffmpeg_proc = subprocess.Popen(
            ffmpeg_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE
        )
        
        # Pass the compressed bytes to ffmpeg via stdin and read decoded PCM float32 bytes
        pcm_bytes, err = ffmpeg_proc.communicate(input=audio_bytes)
        
        if len(pcm_bytes) == 0:
            raise Exception("FFmpeg returned empty PCM data.")

        # Convert bytes to standard float32 numpy array for faster-whisper
        audio_array = np.frombuffer(pcm_bytes, dtype=np.float32)
        return audio_array

    except Exception as e:
        raise Exception(f"Decoding error: {e}")

def transcribe_audio_array(audio_array, model_size="base"):
    """
    Runs transcription on an in-memory float32 audio array using faster-whisper.
    """
    print(f"[INFO] Loading Whisper '{model_size}' model...")
    model = WhisperModel(model_size, device="cpu", compute_type="int8")

    print("[INFO] Transcribing audio stream...")
    start_time = time.time()

    # transcribe audio
    segments, info = model.transcribe(
        audio_array,
        beam_size=5,
        vad_filter=True, # skip silences for major speedup
        vad_parameters={"min_silence_duration_ms": 500}
    )

    print(f"Detected language: '{info.language}' (confidence: {info.language_probability:.2%})")
    print("-" * 55)
    print("TRANSCRIPTION:")
    print("-" * 55)

    formatted_lines = []
    for segment in segments:
        s = segment.start
        hours = int(s // 3600)
        minutes = int((s % 3600) // 60)
        secs = int(s % 60)
        timestamp = f"{hours:02d}:{minutes:02d}:{secs:02d}"
        
        line = f"[{timestamp}] {segment.text.strip()}"
        print(line)
        formatted_lines.append(line)

    print("-" * 55)
    elapsed = time.time() - start_time
    print(f"✅ Finished transcription in {elapsed:.2f} seconds.")
    return formatted_lines

if __name__ == "__main__":
    if len(sys.argv) < 2:
        url_input = input("Paste YouTube URL or video ID: ").strip()
    else:
        url_input = sys.argv[1]

    if not url_input:
        print("Error: No YouTube link or video ID provided.")
        sys.exit(1)

    video_id = extract_video_id(url_input)
    video_url = f"https://www.youtube.com/watch?v={video_id}"

    try:
        audio_data = stream_audio_to_ram(video_url)
        lines = transcribe_audio_array(audio_data)
        
        # Save transcript to file
        output_filename = f"{video_id}_whisper_transcript.txt"
        with open(output_filename, "w", encoding="utf-8") as f:
            f.write("\n".join(lines))
        print(f"💾 Saved to: {output_filename}")

    except Exception as e:
        print(f"\n❌ Error: {e}")
