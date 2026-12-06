const variants = {
  zh: {
    labels: ['旧布局：checkpoint 在表内', '#70994：checkpoint 搬到独立 block', '旧 LMCache 按表读，漏存 Mamba state', '#7215 从 hand-off 补齐，把 block 保留到写入结束'],
    waiting: '尚未写入', missing: '缺 Mamba state', play: '播放四步', pause: '暂停',
    lead: '可恢复前缀', expected: '8,640（预期）',
  },
  en: {
    labels: ['Before: the checkpoint is in the block table', '#70994: the checkpoint moves to a detached block', 'Old LMCache reads the table and skips this Mamba object', '#7215 takes the offered block and keeps it alive through store'],
    waiting: 'Not stored yet', missing: 'Mamba state missing', play: 'Play all four steps', pause: 'Pause',
    lead: 'Recoverable prefix', expected: '8,640 (expected)',
  },
};
for (const root of document.querySelectorAll('[data-mamba-demo]')) {
  const words = variants[root.dataset.mambaDemo];
  const controls = root.querySelector('.mamba-controls');
  const btn = key => root.querySelector('[data-go="'+key+'"]');
  const cell = key => root.querySelector('[data-cell="'+key+'"]');
  const states = [
    ['state@8640','—','state@8640','8,640',''],
    ['null','state@8640',words.waiting,'—','detached'],
    ['null','state@8640',words.missing,'7,680',''],
    ['null','state@8640','state@8640',words.expected,'stored'],
  ];
  let index=0;
  let timer;
  const stop = () => { clearInterval(timer); timer=undefined; btn('play').textContent=words.play; };
  function draw(next) {
    const previous=index;
    index=next;
    const [table, detached, stored, count, motion] = states[index];
    root.querySelector('[data-caption]').textContent = (index+1)+' / 4 · '+words.labels[index];
    for (const [key,value] of [['table', table],['detached', detached],['stored', stored]]) {
      cell(key).textContent=value;
      cell(key).className=value.startsWith('state')?'state':'empty';
      if (value===words.missing) cell(key).classList.add('missing');
    }
    root.querySelector('[data-result]').textContent=words.lead+' · '+count+(count==='—'?'':' tokens / rank');
    btn('previous').disabled=index===0;
    btn('next').disabled=index===states.length-1;
    if (motion && index===previous+1 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const from=cell(motion==='stored'?'detached':'table').getBoundingClientRect();
      const to=cell(motion).getBoundingClientRect();
      cell(motion).animate([{transform:'translateY('+(from.top-to.top)+'px)'},{transform:'translateY(0)'}],{duration:530,easing:'ease-out'});
    }
  }
  btn('previous').onclick=()=>{stop();draw(Math.max(0,index-1));};
  btn('next').onclick=()=>{stop();draw(Math.min(3,index+1));};
  btn('play').onclick=()=>{
    if (timer) {stop();return;}
    draw(0);btn('play').textContent=words.pause;
    timer=setInterval(()=>{draw(index+1);if(index===3)stop();},1700);
  };
  controls.hidden=false;
  draw(0);
}
for (const root of document.querySelectorAll('[data-mamba-ranks]')) {
  for (const control of root.querySelectorAll('[data-rank]')) {
    control.onclick=()=>{
      for (const button of root.querySelectorAll('[data-rank]')) button.setAttribute('aria-pressed', String(button===control));
      for (const cell of root.querySelectorAll('[data-position]')) cell.textContent='R'+control.dataset.rank+' · '+cell.dataset.position;
    };
  }
  root.querySelector('.mamba-controls').hidden=false;
}
