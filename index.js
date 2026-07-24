// Global variables to track state
let ytPlayer = null;
let isPlayerReady = false;
let transcriptSegments = [];
let filteredSegments = [];
let activeSegmentIndex = -1;
let playbackSyncInterval = null;

// Extractor function for YouTube Video ID
function extractVideoId(url) {
    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=|\?v=|shorts\/)([^#\&\?]*).*/;
    const match = url.match(regExp);
    return (match && match[2].length === 11) ? match[2] : url.trim();
}

// Format seconds into HH:MM:SS
function formatTime(totalSeconds) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

// Fetch transcript from our Netlify serverless function
async function fetchTranscript() {
    const urlInput = document.getElementById('youtube-url').value.trim();
    if (!urlInput) {
        showError('Please enter a valid YouTube video URL or ID.');
        return;
    }

    const videoId = extractVideoId(urlInput);
    if (!videoId) {
        showError('Could not parse a valid 11-character YouTube video ID.');
        return;
    }

    // Reset UI State
    hideError();
    document.getElementById('placeholder-message').style.display = 'none';
    document.getElementById('loader').style.display = 'flex';
    document.getElementById('fetch-btn').disabled = true;
    document.getElementById('fetch-btn').innerText = 'Fetching...';
    
    // Clear old segments from display
    clearTranscriptDisplay();

    try {
        // Fetch from Netlify serverless endpoint
        const response = await fetch(`/.netlify/functions/get_transcript?url=${encodeURIComponent(videoId)}`);
        
        if (!response.ok) {
            const errData = await response.json();
            throw new Error(errData.error || `HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        
        if (!data.segments || data.segments.length === 0) {
            throw new Error('No transcript segments returned from YouTube API.');
        }

        // Store transcript globally
        transcriptSegments = data.segments;
        filteredSegments = [...transcriptSegments];

        // Setup the workspace UI
        renderTranscript(filteredSegments);
        loadYoutubeVideo(videoId);
        
        // Enable search and export utilities
        document.getElementById('search-bar').disabled = false;
        document.getElementById('search-bar').value = '';
        document.getElementById('export-controls').style.display = 'block';
        
    } catch (err) {
        console.error('Fetch Error:', err);
        showError(err.message || 'An unexpected error occurred while fetching transcript.');
        document.getElementById('placeholder-message').style.display = 'flex';
    } finally {
        document.getElementById('loader').style.display = 'none';
        document.getElementById('fetch-btn').disabled = false;
        document.getElementById('fetch-btn').innerHTML = `
            <svg style="width: 18px; height: 18px;" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 11-3-3 3 3 0 013 3z"></path>
            </svg>
            Fetch Transcript
        `;
    }
}

// Render transcript list to the scroll container
function renderTranscript(segments) {
    const board = document.getElementById('transcript-board');
    
    // Remove existing transcript items (keep loader and placeholders)
    const itemsToRemove = board.querySelectorAll('.transcript-item, .no-results-msg');
    itemsToRemove.forEach(el => el.remove());

    if (segments.length === 0) {
        const noResults = document.createElement('div');
        noResults.className = 'no-results-msg no-data-msg';
        noResults.innerHTML = `
            <p style="font-size:0.9rem;">No segments match your search.</p>
        `;
        board.appendChild(noResults);
        return;
    }

    segments.forEach((seg, idx) => {
        const item = document.createElement('div');
        item.className = 'transcript-item';
        item.dataset.index = idx;
        item.dataset.seconds = seg.seconds;

        // Click event to seek video
        item.addEventListener('click', () => {
            if (ytPlayer && isPlayerReady) {
                ytPlayer.seekTo(seg.seconds, true);
                
                // Highlight item manually on click
                highlightActiveSegment(idx);
            }
        });

        const timeSpan = document.createElement('span');
        timeSpan.className = 'timestamp';
        timeSpan.textContent = seg.timestamp;

        const textSpan = document.createElement('span');
        textSpan.className = 'transcript-text';
        textSpan.textContent = seg.text;

        item.appendChild(timeSpan);
        item.appendChild(textSpan);
        board.appendChild(item);
    });
}

// Filter segments instantly based on search query
function filterTranscript() {
    const query = document.getElementById('search-bar').value.toLowerCase().trim();
    if (!query) {
        filteredSegments = [...transcriptSegments];
    } else {
        filteredSegments = transcriptSegments.filter(seg => 
            seg.text.toLowerCase().includes(query)
        );
    }
    renderTranscript(filteredSegments);
}

// Load and embed YouTube Video Player using IFrame Player API
function loadYoutubeVideo(videoId) {
    // Hide placeholder, show player target
    document.getElementById('video-placeholder').style.display = 'none';
    document.getElementById('yt-player').style.display = 'block';

    if (ytPlayer) {
        // Player already exists, simply load new video
        ytPlayer.loadVideoById(videoId);
        return;
    }

    // Initialize New IFrame Player
    ytPlayer = new YT.Player('yt-player', {
        height: '100%',
        width: '100%',
        videoId: videoId,
        playerVars: {
            'playsinline': 1,
            'rel': 0
        },
        events: {
            'onReady': onPlayerReady,
            'onStateChange': onPlayerStateChange
        }
    });
}

// YouTube Player Ready Event Callback
function onPlayerReady(event) {
    isPlayerReady = true;
}

// Player State Changes Callback (Start/Stop Sync Loop)
function onPlayerStateChange(event) {
    if (event.data === YT.PlayerState.PLAYING) {
        startSyncLoop();
    } else {
        stopSyncLoop();
    }
}

// Active Playback Synchronization Loop
function startSyncLoop() {
    if (playbackSyncInterval) clearInterval(playbackSyncInterval);
    
    playbackSyncInterval = setInterval(() => {
        if (!ytPlayer || !isPlayerReady) return;
        
        const currentTime = ytPlayer.getCurrentTime();
        
        // Find segment matching the current video time
        // Find the segment whose start time is closest to but less than the current time
        let matchingIdx = -1;
        for (let i = 0; i < filteredSegments.length; i++) {
            if (filteredSegments[i].seconds <= currentTime) {
                matchingIdx = i;
            } else {
                break;
            }
        }

        if (matchingIdx !== -1 && matchingIdx !== activeSegmentIndex) {
            highlightActiveSegment(matchingIdx);
        }
    }, 400);
}

function stopSyncLoop() {
    if (playbackSyncInterval) {
        clearInterval(playbackSyncInterval);
        playbackSyncInterval = null;
    }
}

// Highlight the currently playing transcript segment and scroll it into view
function highlightActiveSegment(index) {
    activeSegmentIndex = index;
    const board = document.getElementById('transcript-board');
    const items = board.querySelectorAll('.transcript-item');
    
    items.forEach((item, idx) => {
        if (idx === index) {
            item.classList.add('active-playing');
            // Smoothly scroll the highlighted element to the center/nearest of the scroll board
            item.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
            item.classList.remove('active-playing');
        }
    });
}

// Clear displayed segments
function clearTranscriptDisplay() {
    const board = document.getElementById('transcript-board');
    const itemsToRemove = board.querySelectorAll('.transcript-item, .no-results-msg');
    itemsToRemove.forEach(el => el.remove());
}

// Show/Hide Alert Error Banner
function showError(message) {
    const banner = document.getElementById('error-banner');
    const label = document.getElementById('error-message');
    label.textContent = message;
    banner.style.display = 'flex';
}

function hideError() {
    document.getElementById('error-banner').style.display = 'none';
}

// Download transcript as a local text file
function downloadTranscript() {
    if (transcriptSegments.length === 0) return;

    let textContent = '';
    transcriptSegments.forEach(seg => {
        textContent += `[${seg.timestamp}] ${seg.text}\n`;
    });

    const blob = new Blob([textContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    
    // Default file name based on loaded video URL or ID
    const filename = `transcript_${Date.now()}.txt`;
    
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    
    // Clean up
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}
