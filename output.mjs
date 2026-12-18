// A progress redraw arrives in many small PTY writes. xterm preserves write
// order and batches parsing. Waiting for each individual callback makes the
// display fall behind a running goal, especially beside a busy editor.
export function terminalOutput(getRenderer,signal,rendered) {
  let count=0,bytes=0,drain;
  const empty=()=>{
    const resolve=drain;
    drain=undefined;
    resolve?.();
  };
  const wait=()=>count ? new Promise(resolve=>{drain=resolve;}) : undefined;
  // pipeTo waits for the current write before aborting its destination.
  // A disconnected terminal might never invoke a queued callback.
  signal.addEventListener('abort',empty,{once:true});
  return new WritableStream({
    write(data) {
      const renderer=!signal.aborted && getRenderer();
      if (!renderer) return;
      // The kernel can reuse its input once write returns.
      const copy=typeof data==='string' ? data : new Uint8Array(data);
      const size=typeof copy==='string' ? copy.length*2 : copy.byteLength;
      if (!size) return;
      count++;
      bytes+=size;
      let done=false;
      renderer.write(copy,()=>{
        if (done || signal.aborted) return;
        done=true;
        bytes-=size;
        if (!--count) empty();
        rendered?.();
      });
      // Bound small writes and bulk output independently. At either limit
      // wait for the renderer to consume this batch before reading more.
      if (count>=256 || bytes>=128*1024) return wait();
    },
    close() {
      if (!signal.aborted) return wait();
    },
  });
}
