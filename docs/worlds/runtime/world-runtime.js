  // =====================================================================
  // 真实 3D 世界规则运行时：1u = 1m · Rapier 高度场物理 · 太阳 PBR 光照 · 确定性时间轴
  // 内嵌在底座主作用域内，共享 T / HALF / CELL / COS / scene / renderer 等。
  // 坐标：东 +X / 西 −X / 南 +Z / 北 −Z / 上 +Y；物理步长 1/60s；所有尺度同源派生。
  // =====================================================================
  var PHYS = { dt: DT, world: null, ready: !!rapierReady };
  var TL = {
    tick: 0, baseTick: 0, duration: 720, playing: true, speed: 1, acc: 0,
    log: [], commandLog: [], synth: false
  };
  var TOWN = {
    initialSnapshot: null, windmill: null, lampMats: [], windowMats: [],
    surfaceMats: [], extra: [], dropSeq: 0, lastEvent: '', terrain: null
  };
  var bgColor = new T.Color();
  var TERR_N = 96;
  var TERR_STEP = (HALF * 2) / TERR_N;

  // ---------- 确定性高度场：街道与广场压平，街区自然起伏 ----------
  function heightAt(x, z) {
    var ax = Math.abs(x), az = Math.abs(z);
    var roadGap = Math.min(ax - 11, az - 13);
    var plazaGap = Math.max(ax - 27, az - 27);
    var fade = Math.max(0, Math.min(1, Math.min(roadGap, plazaGap) / 14));
    var h = 1.15 * Math.sin(x * 0.055) * Math.cos(z * 0.048)
          + 0.55 * Math.sin(x * 0.11 + z * 0.085)
          + 0.30 * Math.cos(x * 0.032 - z * 0.061);
    return fade * h;
  }
  function pbr(color, rough, metal) {
    return new T.MeshStandardMaterial({
      color: color,
      roughness: rough === undefined ? 0.86 : rough,
      metalness: metal === undefined ? 0.02 : metal
    });
  }
  function glowMat(color, intensity) {
    return new T.MeshStandardMaterial({
      color: color, emissive: color, emissiveIntensity: intensity || 0,
      roughness: 0.35, metalness: 0.05
    });
  }
  function solid(geo, material, cast) {
    var m = new T.Mesh(geo, material);
    m.castShadow = cast !== false;
    m.receiveShadow = true;
    return m;
  }
  function quatOfAxisY(angle) {
    var h = angle / 2;
    return { x: 0, y: Math.sin(h), z: 0, w: Math.cos(h) };
  }
  function vec3(v) { return { x: v.x, y: v.y, z: v.z }; }
  function syncGravity() {
    if (PHYS.world) PHYS.world.gravity = { x: 0, y: -COS.g, z: 0 };
  }
  function shapeCollider(shape, w, h, d) {
    if (shape === 'sphere') return RAPIER.ColliderDesc.ball(Math.max(w, h, d) / 2);
    if (shape === 'cylinder') return RAPIER.ColliderDesc.cylinder(h / 2, w / 2);
    return RAPIER.ColliderDesc.cuboid(w / 2, h / 2, d / 2);
  }

  // ---------- 物理世界：高度场与真实 SI 重力 ----------
  if (rapierReady && RAPIER.World) {
    PHYS.world = new RAPIER.World({ x: 0, y: -COS.g, z: 0 });
    PHYS.world.timestep = PHYS.dt;

    var heights = new Float32Array((TERR_N + 1) * (TERR_N + 1));
    for (var ix = 0; ix <= TERR_N; ix++) {
      for (var iz = 0; iz <= TERR_N; iz++) {
        heights[ix * (TERR_N + 1) + iz] = heightAt(-HALF + ix * TERR_STEP, -HALF + iz * TERR_STEP);
      }
    }
    var terrainBody = PHYS.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    PHYS.world.createCollider(
      RAPIER.ColliderDesc.heightfield(TERR_N, TERR_N, heights, { x: HALF * 2, y: 1, z: HALF * 2 })
        .setFriction(0.85).setRestitution(0.04),
      terrainBody
    );
    var walls = [
      { x: 0, z: -HALF - 1, hx: HALF + 1, hz: 1 },
      { x: 0, z: HALF + 1, hx: HALF + 1, hz: 1 },
      { x: -HALF - 1, z: 0, hx: 1, hz: HALF + 1 },
      { x: HALF + 1, z: 0, hx: 1, hz: HALF + 1 }
    ];
    for (var wi = 0; wi < walls.length; wi++) {
      var w = walls[wi];
      var wb = PHYS.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(w.x, 20, w.z));
      PHYS.world.createCollider(RAPIER.ColliderDesc.cuboid(w.hx, 22, w.hz), wb);
    }
    [-LAYER, LAYER].forEach(function (y) {
      var pb = PHYS.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, y - 0.25, 0));
      PHYS.world.createCollider(RAPIER.ColliderDesc.cuboid(HALF, 0.25, HALF), pb);
    });
  }

  // ---------- 刚体注册与同步 ----------
  function attachRigid(rec, opts) {
    opts = opts || {};
    if (!PHYS.world) return null;
    var shape = opts.shape || rec.kind || 'box';
    var w = opts.w || rec.w || 1, h = opts.h || rec.h || 1, d = opts.d || rec.d || 1;
    var centerY = opts.centerY === undefined ? h / 2 : opts.centerY;
    var p = rec.group.position;
    var desc;
    if (opts.staticBody) desc = RAPIER.RigidBodyDesc.fixed();
    else if (opts.kinematic) desc = RAPIER.RigidBodyDesc.kinematicPositionBased();
    else desc = RAPIER.RigidBodyDesc.dynamic()
      .setLinearDamping(0.22).setAngularDamping(0.55).setCanSleep(true);
    desc.setTranslation(p.x, p.y + centerY, p.z);
    if (opts.rotY) desc.setRotation(quatOfAxisY(opts.rotY));
    var body = PHYS.world.createRigidBody(desc);
    var col = shapeCollider(shape, w, h, d)
      .setDensity(opts.density === undefined ? 550 : opts.density)
      .setFriction(opts.friction === undefined ? 0.75 : opts.friction)
      .setRestitution(opts.restitution === undefined ? 0.08 : opts.restitution);
    PHYS.world.createCollider(col, body);
    var tr = body.translation();
    rec.phys = {
      handle: body.handle, body: body, centerY: centerY,
      owner: opts.staticBody ? 'static' : (opts.kinematic ? 'timeline' : 'physics'),
      prev: { x: tr.x, y: tr.y - centerY, z: tr.z },
      cur: { x: tr.x, y: tr.y - centerY, z: tr.z }
    };
    return rec.phys;
  }
  function bodyOf(rec) {
    if (!rec || !rec.phys || !PHYS.world) return null;
    if (!rec.phys.body) rec.phys.body = PHYS.world.getRigidBody(rec.phys.handle);
    return rec.phys.body;
  }
  function rebindBodies() {
    if (!PHYS.world) return;
    for (var i = 0; i < assets.length; i++) {
      var rec = assets[i];
      if (!rec.phys) continue;
      rec.phys.body = PHYS.world.getRigidBody(rec.phys.handle);
      if (!rec.phys.body) continue;
      var tr = rec.phys.body.translation();
      rec.phys.prev = { x: tr.x, y: tr.y - rec.phys.centerY, z: tr.z };
      rec.phys.cur = { x: tr.x, y: tr.y - rec.phys.centerY, z: tr.z };
      var rot = rec.phys.body.rotation();
      rec.group.quaternion.set(rot.x, rot.y, rot.z, rot.w);
    }
  }

  // 外部通过 __worldBase().placeAsset 放置的素材自动挂真实刚体（默认 1m 木箱）
  var basePlaceAsset = placeAsset;
  placeAsset = function (opts) {
    var res = basePlaceAsset(opts);
    for (var i = assets.length - 1; i >= 0; i--) {
      if (assets[i].id === res.id) {
        attachRigid(assets[i], {
          shape: (opts && opts.kind) || 'box',
          w: (opts && opts.w) || 1, h: (opts && opts.h) || 1, d: (opts && opts.d) || 1,
          density: opts && opts.density, staticBody: opts && opts.staticBody
        });
        break;
      }
    }
    return res;
  };
  var baseRemoveAsset = removeAsset;
  removeAsset = function (id) {
    for (var i = 0; i < assets.length; i++) {
      if (assets[i].id === id && assets[i].phys) {
        var b = bodyOf(assets[i]);
        if (b && PHYS.world) PHYS.world.removeRigidBody(b);
        break;
      }
    }
    return baseRemoveAsset(id);
  };

  // ---------- 天空 · 太阳 · 雾 · 真实地形 ----------
  var sun = new T.DirectionalLight(0xfff3dc, 1.6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -140; sun.shadow.camera.right = 140;
  sun.shadow.camera.top = 140; sun.shadow.camera.bottom = -140;
  sun.shadow.camera.near = 10; sun.shadow.camera.far = 420;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.04;
  scene.add(sun);
  scene.add(sun.target);
  var hemi = new T.HemisphereLight(0xbcd6ef, 0x6d5c48, 0.65);
  scene.add(hemi);
  scene.fog = new T.FogExp2(0xa9c4dc, 0.0016);

  function skyTexture() {
    var c = document.createElement('canvas');
    c.width = 8; c.height = 256;
    var g = c.getContext('2d');
    var grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, '#123058');
    grad.addColorStop(0.45, '#3d7db8');
    grad.addColorStop(0.72, '#8eb9d8');
    grad.addColorStop(1, '#cddde4');
    g.fillStyle = grad;
    g.fillRect(0, 0, 8, 256);
    var tex = new T.CanvasTexture(c);
    tex.encoding = T.sRGBEncoding;
    return tex;
  }
  var skyMat = new T.MeshBasicMaterial({ map: skyTexture(), side: T.BackSide, fog: false, depthWrite: false });
  var skyBall = new T.Mesh(new T.SphereGeometry(1100, 24, 16), skyMat);
  skyBall.name = 'sky-dome';
  scene.add(skyBall);
  var sunDisc = new T.Mesh(new T.SphereGeometry(7, 16, 12), new T.MeshBasicMaterial({ color: 0xfff1c9, fog: false }));
  sunDisc.name = 'sun-disc';
  scene.add(sunDisc);

  function groundTexture() {
    var c = document.createElement('canvas');
    c.width = c.height = 512;
    var g = c.getContext('2d');
    var seed = 20261231;
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
    g.fillStyle = '#697457';
    g.fillRect(0, 0, 512, 512);
    var blocks = [
      { x: 0, y: 0, w: 222, h: 220, c: '#677555' },
      { x: 292, y: 0, w: 220, h: 220, c: '#82775f' },
      { x: 0, y: 292, w: 222, h: 220, c: '#7d745f' },
      { x: 292, y: 292, w: 220, h: 220, c: '#607052' }
    ];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      g.fillStyle = b.c;
      g.fillRect(b.x, b.y, b.w, b.h);
    }
    for (var k = 0; k < 16000; k++) {
      g.fillStyle = rnd() > 0.5 ? 'rgba(255,250,230,.06)' : 'rgba(28,24,16,.07)';
      g.fillRect(Math.floor(rnd() * 512), Math.floor(rnd() * 512), 2, 2);
    }
    var tex = new T.CanvasTexture(c);
    tex.encoding = T.sRGBEncoding;
    tex.anisotropy = 4;
    return tex;
  }
  function buildTerrain() {
    var geo = new T.PlaneGeometry(HALF * 2, HALF * 2, TERR_N, TERR_N).rotateX(-Math.PI / 2);
    var pos = geo.attributes.position;
    var colors = new Float32Array(pos.count * 3);
    var low = new T.Color(0x6a7b5a), high = new T.Color(0x8d8068), tmp = new T.Color();
    for (var i = 0; i < pos.count; i++) {
      var x = pos.getX(i), z = pos.getZ(i);
      var y = heightAt(x, z);
      pos.setY(i, y);
      tmp.copy(low).lerp(high, Math.max(0, Math.min(1, (y + 1.4) / 2.8)));
      colors[i * 3] = tmp.r; colors[i * 3 + 1] = tmp.g; colors[i * 3 + 2] = tmp.b;
    }
    geo.setAttribute('color', new T.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    var mat = new T.MeshStandardMaterial({
      map: groundTexture(), vertexColors: true, roughness: 0.96, metalness: 0
    });
    mat.userData.baseColor = new T.Color(0xffffff);
    TOWN.surfaceMats.push(mat);
    var mesh = new T.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = 'town-terrain';
    gMid.add(mesh);
    TOWN.terrain = mesh;
  }
  // 地形已覆盖整个 240×240 平面，隐藏底座深色底板以免从起伏低处透出黑斑
  var basePlane = gMid.getObjectByName('plane-surface');
  if (basePlane) basePlane.visible = false;
  buildTerrain();

  function flatStrip(x, z, w, d, color, y, name, rough) {
    var mat = pbr(color, rough === undefined ? 0.92 : rough);
    mat.userData.baseColor = new T.Color(color);
    TOWN.surfaceMats.push(mat);
    var m = new T.Mesh(new T.PlaneGeometry(w, d).rotateX(-Math.PI / 2), mat);
    m.position.set(x, y, z);
    m.receiveShadow = true;
    m.name = name || 'town-road';
    gMid.add(m);
    return m;
  }

  // ---------- 小镇建模（1u = 1m，真实尺度） ----------
  var TOWN_SEQ = 0;
  function boxMesh(w, h, d, color, rough) {
    return solid(new T.BoxGeometry(w, h, d), pbr(color, rough));
  }
  function townAdd(spec) {
    TOWN_SEQ += 1;
    var id = spec.id || ('town-' + TOWN_SEQ);
    var w = spec.w || 1, h = spec.h || 1, d = spec.d || 1;
    var g = new T.Group();
    g.name = 'town:' + id;
    g.userData.assetId = id;
    var bodyMesh = spec.build ? spec.build(g, w, h, d) : boxMesh(w, h, d, spec.color || 0xc2b8a6);
    bodyMesh.name = 'town-body:' + id;
    bodyMesh.userData.assetId = id;
    bodyMesh.position.y = h / 2;
    g.add(bodyMesh);
    if (spec.label) {
      var lb = makeLabel(spec.label, spec.sub || '', '#e8e4da', 20, spec.labelH || 2.2);
      lb.position.set(0, h + (spec.labelH || 2.2) + (spec.tower || 0), 0);
      g.add(lb);
    }
    g.position.set(spec.x || 0, spec.ground === false ? (spec.y || 0) : heightAt(spec.x || 0, spec.z || 0), spec.z || 0);
    if (spec.rotY) g.rotation.y = spec.rotY;
    gAssets.add(g);
    var rec = {
      id: id, name: spec.label || id, kind: spec.shape || 'box',
      group: g, mesh: bodyMesh, w: w, h: h, d: d, radius: Math.max(w, d) / 2
    };
    assets.push(rec);
    rebuildPickables();
    if (spec.noPhysics !== true) {
      attachRigid(rec, {
        shape: spec.shape || 'box', w: w, h: h, d: d,
        staticBody: !!spec.staticBody, kinematic: !!spec.kinematic,
        density: spec.density, rotY: spec.rotY,
        friction: spec.friction, restitution: spec.restitution,
        centerY: spec.centerY === undefined ? h / 2 : spec.centerY
      });
    }
    return rec;
  }
  function building(spec) {
    var w = spec.w, h = spec.h, d = spec.d;
    var wallColor = spec.color || 0xd8cbb6;
    var roofColor = spec.roof || 0x8a5540;
    var rec = townAdd({
      id: spec.id, label: spec.label, x: spec.x, z: spec.z, rotY: spec.rotY || 0,
      w: w, h: h, d: d, staticBody: true,
      build: function (g) {
        var plinth = solid(new T.BoxGeometry(w + 1.2, 0.45, d + 1.2), pbr(0x8f887a, 0.95));
        plinth.position.y = 0.22;
        g.add(plinth);
        var wall = solid(new T.BoxGeometry(w, h, d), pbr(wallColor, 0.88));
        wall.position.y = h / 2;
        g.add(wall);
        // 屋檐 + 四坡屋顶
        var eave = solid(new T.BoxGeometry(w + 1.4, 0.4, d + 1.4), pbr(shade(roofColor, 0.8), 0.8));
        eave.position.y = h + 0.2;
        g.add(eave);
        var roofH = spec.roofH || 4;
        var roof = solid(new T.ConeGeometry(Math.max(w, d) * 0.76, roofH, 4).rotateY(Math.PI / 4), pbr(roofColor, 0.82));
        roof.position.y = h + roofH / 2 + 0.35;
        g.add(roof);
        // 门窗与窗台（真实尺度：门 2.1m，窗 1.1×1.3m）
        var door = solid(new T.BoxGeometry(1.5, 2.3, 0.18), pbr(0x5a4030, 0.7));
        door.position.set(0, 1.35, d / 2 + 0.09);
        g.add(door);
        var wm = glowMat(0xffe0a6, 0.05);
        TOWN.windowMats.push(wm);
        var frameMat = pbr(0x6b5b4b, 0.8);
        var cols = Math.max(2, Math.floor((w - 2) / 3.4));
        var rows = Math.max(1, Math.floor((h - 3) / 3.2));
        for (var r = 0; r < rows; r++) {
          for (var c = 0; c < cols; c++) {
            var wx = -w / 2 + 2.2 + c * ((w - 4.4) / Math.max(1, cols - 1));
            var wy = 3.6 + r * 3.2;
            if (Math.abs(wx) < 1.3 && r === 0) continue;
            var pane = solid(new T.BoxGeometry(1.1, 1.3, 0.12), wm, false);
            pane.position.set(wx, wy, d / 2 + 0.08);
            g.add(pane);
            var sill = solid(new T.BoxGeometry(1.35, 0.14, 0.28), frameMat, false);
            sill.position.set(wx, wy - 0.72, d / 2 + 0.12);
            g.add(sill);
          }
        }
        if (spec.tower) {
          var tw = 4.2, th = spec.tower;
          var t = solid(new T.BoxGeometry(tw, th, tw), pbr(shade(wallColor, 0.94), 0.88));
          t.position.set(0, h + th / 2, 0);
          g.add(t);
          var spire = solid(new T.ConeGeometry(tw * 0.85, 5, 4).rotateY(Math.PI / 4), pbr(roofColor, 0.82));
          spire.position.set(0, h + th + 2.5, 0);
          g.add(spire);
          var clock = solid(
            new T.CylinderGeometry(1.35, 1.35, 0.16, 24).rotateX(Math.PI / 2),
            pbr(0xf0e9d8, 0.5), false
          );
          clock.position.set(0, h + th * 0.62, tw / 2 + 0.1);
          g.add(clock);
        }
        if (spec.porch) {
          for (var p = -1; p <= 1; p += 2) {
            var col = solid(new T.CylinderGeometry(0.28, 0.32, 3.6, 12), pbr(0xd8cbb6, 0.85));
            col.position.set(p * 2.1, 1.8, d / 2 + 1.5);
            g.add(col);
          }
          var canopy = solid(new T.BoxGeometry(6, 0.35, 3), pbr(roofColor, 0.8));
          canopy.position.set(0, 3.75, d / 2 + 1.5);
          g.add(canopy);
        }
        return wall;
      }
    });
    return rec;
  }
  function tree(x, z, scale) {
    var s = scale || 1;
    return townAdd({
      id: 'tree-' + TOWN_SEQ, x: x, z: z, w: 1.2 * s, h: 7.5 * s, d: 1.2 * s,
      staticBody: true, shape: 'cylinder',
      build: function (g) {
        var trunk = solid(new T.CylinderGeometry(0.28 * s, 0.42 * s, 2.8 * s, 10), pbr(0x5d4632, 0.95));
        trunk.position.y = 1.4 * s;
        g.add(trunk);
        for (var i = 0; i < 3; i++) {
          var crown = solid(
            new T.ConeGeometry((2.6 - i * 0.5) * s, 2.9 * s, 10),
            pbr(shade(0x4d7b57, 0.85 + i * 0.08), 0.92)
          );
          crown.position.y = (3.4 + i * 1.55) * s;
          g.add(crown);
        }
        return trunk;
      }
    });
  }
  function lamp(x, z) {
    var lm = glowMat(0xffd591, 0.08);
    TOWN.lampMats.push(lm);
    return townAdd({
      id: 'lamp-' + TOWN_SEQ, x: x, z: z, w: 0.3, h: 5.2, d: 0.3,
      staticBody: true,
      build: function (g) {
        var pole = solid(new T.CylinderGeometry(0.11, 0.16, 5, 10), pbr(0x4c555c, 0.6, 0.4));
        pole.position.y = 2.5;
        g.add(pole);
        var head = solid(new T.SphereGeometry(0.38, 12, 10), lm, false);
        head.position.y = 5.1;
        g.add(head);
        return pole;
      }
    });
  }
  function crate(x, z, id) {
    var rec = townAdd({
      id: id || ('crate-' + TOWN_SEQ), label: '木箱', labelH: 0.9,
      x: x, y: heightAt(x, z), z: z,
      w: 1, h: 1, d: 1, color: 0xb9844c, density: 480, restitution: 0.1
    });
    return rec;
  }
  function barrel(x, z) {
    return townAdd({
      id: 'barrel-' + TOWN_SEQ, x: x, y: heightAt(x, z), z: z,
      w: 0.8, h: 1.2, d: 0.8, shape: 'cylinder', color: 0x8c5d3c, density: 520
    });
  }

  function showEvent(text) {
    TOWN.lastEvent = text;
    if (TL.synth) return;
    var el = document.getElementById('tl-event');
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(showEvent._timer);
    showEvent._timer = setTimeout(function () { el.classList.remove('show'); }, 2400);
  }
  function impulseNear(x, z, power) {
    if (!PHYS.world) return;
    var r = 22;
    for (var i = 0; i < assets.length; i++) {
      var rec = assets[i];
      if (!rec.phys || rec.phys.owner !== 'physics') continue;
      var b = bodyOf(rec);
      if (!b || b.bodyType() !== RAPIER.RigidBodyType.Dynamic) continue;
      var p = b.translation();
      var dx = p.x - x, dz = p.z - z;
      var dist = Math.sqrt(dx * dx + dz * dz) || 1;
      if (dist > r) continue;
      var f = (1 - dist / r) * power * b.mass();
      b.applyImpulse({ x: (dx / dist) * f, y: f * 0.22, z: (dz / dist) * f }, true);
      b.wakeUp();
    }
    emitPulse(x, z);
  }
  function dropCrate() {
    var id = 'crate-drop-' + (++TOWN.dropSeq);
    var x = 8 + (TOWN.dropSeq % 3) * 1.8, z = 6;
    var rec = crate(x, 0, id);
    TOWN.extra.push(rec);
    if (rec.phys && rec.phys.body) {
      rec.phys.body.setTranslation({ x: x, y: 14, z: z }, true);
      rec.phys.prev = { x: x, y: 13.5, z: z };
      rec.phys.cur = { x: x, y: 13.5, z: z };
      rec.group.position.set(x, 13.5, z);
    }
    TL.commandLog.push({ tick: TL.tick, type: 'town.dropCrate', id: id });
    showEvent('投放 1m 木箱 · 重力 ' + COS.g.toFixed(2) + ' m/s²');
    return rec;
  }

  // ---------- 时间轴：太阳方位角驱动昼夜 + 事件轨道 ----------
  var PROPERTY_TRACKS = {
    windTurns: [ { t: 0, v: 0 }, { t: 240, v: 0.8 }, { t: 360, v: 2.2 }, { t: 720, v: 5 } ]
  };
  var EVENT_TRACK = [
    { t: 30, text: '黎明 · 小镇苏醒', run: function () {} },
    { t: 120, text: '上午 · 广场集市开张', run: function () {
      TOWN.extra.push(crate(-4, 8), crate(4, 8), barrel(-5, -6));
    } },
    { t: 240, text: '午后 · 一阵风掠过主街', run: function () { impulseNear(-16, 0, 5.5); } },
    { t: 360, text: '黄昏 · 路灯与窗灯亮起', run: function () {} },
    { t: 480, text: '入夜 · 影子退去', run: function () {} },
    { t: 600, text: '深夜 · 小镇安静下来', run: function () {} }
  ];
  function sampleTrack(keys, tick) {
    if (tick <= keys[0].t) return keys[0].v;
    for (var i = 1; i < keys.length; i++) {
      if (tick <= keys[i].t) {
        var a = keys[i - 1], b = keys[i];
        return a.v + (b.v - a.v) * ((tick - a.t) / Math.max(1, b.t - a.t));
      }
    }
    return keys[keys.length - 1].v;
  }
  function applyTimeline(tick) {
    var angle = (tick / TL.duration) * Math.PI * 2 - 0.12;
    var elev = Math.sin(angle);
    var elevNorm = Math.max(0, Math.min(1, (elev + 0.12) / 0.72));
    var azimuth = Math.cos(angle);
    sun.position.set(azimuth * 150, Math.max(6, elev * 155), -55 + Math.sin(angle) * 40);
    sun.target.position.set(0, 0, 0);
    sun.intensity = 0.04 + elevNorm * 1.45;
    sun.color.setRGB(
      1.0,
      0.60 + elevNorm * 0.34,
      0.36 + elevNorm * 0.52
    );
    hemi.intensity = 0.14 + elevNorm * 0.40;
    sunDisc.position.copy(sun.position).normalize().multiplyScalar(950);
    sunDisc.visible = elev > -0.08;
    var night = Math.max(0, 1 - elevNorm * 1.8);
    var dusk = Math.max(0, 1 - Math.abs(elevNorm - 0.15) * 4);
    bgColor.setRGB(
      0.02 + elevNorm * 0.24 + dusk * 0.16,
      0.035 + elevNorm * 0.40 + dusk * 0.05,
      0.08 + elevNorm * 0.62
    );
    scene.background = bgColor;
    scene.fog.color.copy(bgColor);
    scene.fog.density = 0.0010 + night * 0.0012;
    skyMat.color.setRGB(0.18 + elevNorm * 0.82, 0.20 + elevNorm * 0.80, 0.28 + elevNorm * 0.72);
    renderer.toneMappingExposure = 0.58 + elevNorm * 0.28;
    for (var i = 0; i < TOWN.lampMats.length; i++) TOWN.lampMats[i].emissiveIntensity = night * 2.2;
    for (var j = 0; j < TOWN.windowMats.length; j++) TOWN.windowMats[j].emissiveIntensity = night * 1.5;
    var turns = sampleTrack(PROPERTY_TRACKS.windTurns, tick);
    if (TOWN.windmill && TOWN.windmill.body && PHYS.world) {
      TOWN.windmill.body.setNextKinematicRotation(quatOfAxisY(turns * Math.PI * 2));
    }
  }
  function scanEvents(lastTick, currentTick) {
    for (var i = 0; i < EVENT_TRACK.length; i++) {
      var ev = EVENT_TRACK[i];
      if (ev.t > lastTick && ev.t <= currentTick) {
        ev.run();
        showEvent(ev.text);
        TL.log.push({ tick: ev.t, type: 'event', text: ev.text });
      }
    }
  }
  function dispatch(cmd) {
    TL.commandLog.push(Object.assign({ tick: TL.tick }, cmd));
    if (cmd.type === 'town.dropCrate') dropCrate();
    else if (cmd.type === 'town.gust') {
      impulseNear(cmd.x || 0, cmd.z || 0, cmd.power || 5.5);
      showEvent('阵风 · 因果波前按观测光速扩散');
    } else if (cmd.type === 'cosmos.set' && cmd.key) setCosmos(cmd.key, cmd.value);
    return cmd;
  }
  function physicsStep() {
    if (!PHYS.world) return;
    syncGravity();
    PHYS.world.step();
    for (var i = 0; i < assets.length; i++) {
      var rec = assets[i];
      if (!rec.phys || rec.phys.owner === 'static') continue;
      var b = bodyOf(rec);
      if (!b) continue;
      rec.phys.prev = { x: rec.phys.cur.x, y: rec.phys.cur.y, z: rec.phys.cur.z };
      var t = b.translation();
      rec.phys.cur = { x: t.x, y: t.y - rec.phys.centerY, z: t.z };
      var rot = b.rotation();
      if (rec.phys.owner === 'timeline' || Math.abs(rot.x) + Math.abs(rot.z) > 0.0001) {
        rec.group.quaternion.set(rot.x, rot.y, rot.z, rot.w);
      }
    }
  }
  function stepOnce() {
    var last = TL.tick;
    applyTimeline(TL.tick);
    physicsStep();
    TL.tick += 1;
    scanEvents(last, TL.tick);
    if (TL.tick >= TL.duration) {
      if (TL.loop) seek(0);
      else TL.playing = false;
    }
  }
  function renderPhysics(alpha) {
    for (var i = 0; i < assets.length; i++) {
      var rec = assets[i];
      if (!rec.phys || rec.phys.owner === 'static' || draggedRec === rec) continue;
      var a = rec.phys.prev, b = rec.phys.cur;
      rec.group.position.set(
        a.x + (b.x - a.x) * alpha,
        a.y + (b.y - a.y) * alpha,
        a.z + (b.z - a.z) * alpha
      );
    }
  }
  function purgeExtra() {
    for (var i = TOWN.extra.length - 1; i >= 0; i--) {
      var id = TOWN.extra[i].id;
      for (var j = assets.length - 1; j >= 0; j--) {
        if (assets[j].id === id) {
          if (selectedAsset === assets[j]) selectAsset(null);
          gAssets.remove(assets[j].group);
          assets.splice(j, 1);
          break;
        }
      }
    }
    TOWN.extra = [];
    rebuildPickables();
  }
  function restoreInitial() {
    if (PHYS.world && TOWN.initialSnapshot) {
      PHYS.world.free();
      PHYS.world = RAPIER.World.restoreSnapshot(TOWN.initialSnapshot);
      PHYS.world.timestep = PHYS.dt;
      if (TOWN.windmill) TOWN.windmill.body = PHYS.world.getRigidBody(TOWN.windmill.handle);
      purgeExtra();
      rebindBodies();
    } else {
      purgeExtra();
    }
    TL.tick = TL.baseTick;
    TL.acc = 0;
    TL.log = [];
    applyTimeline(TL.baseTick);
    syncTimelineUI();
  }
  function seek(target) {
    var t = Math.max(TL.baseTick, Math.min(TL.duration, Math.round(target)));
    var wasSynth = TL.synth;
    TL.synth = true;
    restoreInitial();
    while (TL.tick < t) stepOnce();
    TL.synth = wasSynth;
    renderPhysics(1);
    syncTimelineUI();
    showEvent('定位到 t ' + (t * PHYS.dt).toFixed(2) + 's · 确定性重演完成');
  }

  // ---------- 街道、广场、建筑、植被 ----------
  flatStrip(0, 0, HALF * 2 - 8, 22, 0x24282c, 0.06, 'town-road-ew', 0.94);
  flatStrip(0, 0, 18, HALF * 2 - 8, 0x24282c, 0.07, 'town-road-ns', 0.94);
  flatStrip(0, 12.2, HALF * 2 - 8, 2.2, 0x938b7c, 0.10, 'town-sidewalk');
  flatStrip(0, -12.2, HALF * 2 - 8, 2.2, 0x938b7c, 0.10, 'town-sidewalk');
  flatStrip(10.2, 0, 2.2, HALF * 2 - 8, 0x938b7c, 0.11, 'town-sidewalk');
  flatStrip(-10.2, 0, 2.2, HALF * 2 - 8, 0x938b7c, 0.11, 'town-sidewalk');
  flatStrip(0, 0, 46, 46, 0x7d7568, 0.13, 'town-plaza', 0.9);
  var plazaLines = gridLines(23, 4, 0x5d574a, 0.25, 0.15, 0);
  plazaLines.name = 'town-plaza-joints';
  gMid.add(plazaLines);
  var square = new T.Mesh(
    new T.RingGeometry(20, 21.2, 64).rotateX(-Math.PI / 2),
    new T.MeshBasicMaterial({ color: COL.bone, transparent: true, opacity: 0.45, side: T.DoubleSide })
  );
  square.position.y = 0.17;
  square.name = 'town-square-ring';
  gMid.add(square);

  building({ id: 'hall', label: '市政厅', x: -44, z: -46, w: 22, h: 11, d: 16, color: 0xc4b69f, roof: 0x8a462f, roofH: 5, tower: 10, porch: true });
  building({ id: 'post', label: '邮局', x: 44, z: -46, w: 14, h: 8, d: 12, color: 0xada390, roof: 0x49606e, roofH: 4 });
  building({ id: 'bakery', label: '面包房', x: -58, z: -22, w: 11, h: 6, d: 9, color: 0xc49e72, roof: 0x924c34, roofH: 3 });
  building({ id: 'inn', label: '旅店', x: -44, z: 46, w: 18, h: 12, d: 14, color: 0xbca88c, roof: 0x5a473a, roofH: 5, porch: true });
  building({ id: 'store', label: '杂货铺', x: 44, z: 46, w: 15, h: 7, d: 12, color: 0x9da7ab, roof: 0x5a6d78, roofH: 4 });
  building({ id: 'home-w', label: '住宅', x: -66, z: 25, w: 9, h: 6, d: 8, color: 0xc6b499, roof: 0x6a4b3d, roofH: 3 });
  building({ id: 'home-e', label: '住宅', x: 66, z: 22, w: 9, h: 6, d: 8, color: 0xb3aca0, roof: 0x576a73, roofH: 3 });
  building({ id: 'barn', label: '谷仓', x: -62, z: -70, w: 14, h: 8, d: 12, color: 0x8f523c, roof: 0x5c372c, roofH: 4 });

  townAdd({
    id: 'watertower', label: '水塔', x: 58, z: -68, w: 4, h: 22, d: 4,
    staticBody: true, shape: 'cylinder',
    build: function (g) {
      var leg = solid(new T.CylinderGeometry(1.8, 2.5, 14, 12), pbr(0x5f6a70, 0.7, 0.25));
      leg.position.y = 7;
      g.add(leg);
      var tank = solid(new T.CylinderGeometry(4.2, 4.2, 7, 20), pbr(0x6f9eb2, 0.55, 0.2));
      tank.position.y = 17.5;
      g.add(tank);
      var cap = solid(new T.ConeGeometry(4.6, 2.2, 20), pbr(0x8d9aa3, 0.65));
      cap.position.y = 22.1;
      g.add(cap);
      return leg;
    }
  });
  townAdd({
    id: 'windmill-tower', label: '风车', x: 62, z: 58, w: 3, h: 16, d: 3,
    staticBody: true, shape: 'cylinder',
    build: function (g) {
      var t = solid(new T.CylinderGeometry(1.6, 2.8, 16, 14), pbr(0xd8cbb6, 0.88));
      t.position.y = 8;
      g.add(t);
      var cap = solid(new T.ConeGeometry(2.2, 2.4, 14), pbr(0x7d5340, 0.85));
      cap.position.y = 17.2;
      g.add(cap);
      return t;
    }
  });
  var bladeGroup = new T.Group();
  bladeGroup.name = 'windmill-blades';
  var hub = solid(new T.CylinderGeometry(0.5, 0.5, 0.8, 12).rotateX(Math.PI / 2), pbr(0x5a4636, 0.7));
  bladeGroup.add(hub);
  for (var bi = 0; bi < 4; bi++) {
    var arm = new T.Group();
    arm.rotation.z = (bi * Math.PI) / 2;
    var spar = solid(new T.BoxGeometry(0.3, 9, 0.3), pbr(0x604632, 0.8));
    spar.position.y = 4.5;
    arm.add(spar);
    var sail = solid(new T.BoxGeometry(2.1, 6.8, 0.1), pbr(0xd8cdb8, 0.9));
    sail.position.set(1.1, 5.4, 0.06);
    arm.add(sail);
    bladeGroup.add(arm);
  }
  var windmillRec = townAdd({
    id: 'windmill-rotor', x: 62, y: 14.5, z: 60.4, w: 0.8, h: 0.8, d: 0.8,
    ground: false, noPhysics: true, staticBody: true,
    build: function (g) { g.add(bladeGroup); return bladeGroup; }
  });
  if (PHYS.world) {
    var wmBody = PHYS.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(62, 14.5, 60.4)
    );
    PHYS.world.createCollider(RAPIER.ColliderDesc.ball(0.4), wmBody);
    TOWN.windmill = { body: wmBody, handle: wmBody.handle, rec: windmillRec };
  }
  townAdd({
    id: 'fountain', label: '喷泉', x: 0, z: 0, w: 8, h: 3.2, d: 8,
    staticBody: true, shape: 'cylinder',
    build: function (g) {
      var basin = solid(new T.CylinderGeometry(4, 4.4, 1.4, 28), pbr(0xa8a091, 0.85));
      basin.position.y = 0.7;
      g.add(basin);
      var water = solid(new T.CylinderGeometry(3.5, 3.5, 0.2, 28), pbr(0x5ba8c4, 0.25, 0.1), false);
      water.position.y = 1.42;
      g.add(water);
      var pillar = solid(new T.CylinderGeometry(0.55, 0.8, 2.2, 16), pbr(0xa8a091, 0.85));
      pillar.position.y = 2.2;
      g.add(pillar);
      var jet = solid(new T.CylinderGeometry(0.35, 0.6, 1.6, 12), pbr(0x7ccbe0, 0.2, 0.1), false);
      jet.position.y = 3.5;
      jet.name = 'town-fountain-jet';
      g.add(jet);
      return basin;
    }
  });
  var treeSpots = [
    [-32, -18, 1.0], [-32, 18, 0.9], [32, -18, 1.05], [32, 18, 0.95],
    [-76, -18, 1.1], [-76, 18, 0.85], [76, -18, 1.0], [76, 18, 1.05],
    [-18, -36, 0.9], [18, -36, 0.95], [-18, 36, 1.0], [18, 36, 0.9]
  ];
  for (var ti = 0; ti < treeSpots.length; ti++) {
    var ts = treeSpots[ti];
    tree(ts[0], ts[1], ts[2]);
  }
  [-30, -16, 16, 30].forEach(function (z) { lamp(-9.2, z); lamp(9.2, z); });
  [-36, 36].forEach(function (x) { lamp(x, -10.5); lamp(x, 10.5); });
  crate(-4, -4); crate(-5.5, -5); barrel(5, 4); barrel(6.2, 3.2);
  townAdd({ id: 'cart', label: '手推车', labelH: 0.9, x: 7, z: 9, w: 2.2, h: 1.1, d: 1.3, color: 0x9e6b45, density: 320 });

  if (PHYS.world) TOWN.initialSnapshot = PHYS.world.takeSnapshot();

  // ---------- 拖拽与刚体交接 ----------
  var draggedRec = null;
  var dragPrev = null;
  function setBodyKinematic(rec, kin) {
    var b = bodyOf(rec);
    if (!b || !rec.phys || rec.phys.owner === 'static') return;
    b.setBodyType(kin ? RAPIER.RigidBodyType.KinematicPositionBased : RAPIER.RigidBodyType.Dynamic, true);
    rec.phys.owner = kin ? 'timeline' : 'physics';
    if (kin) b.wakeUp();
  }
  function monitorDrag() {
    if (assetDrag && assetDrag.rec !== draggedRec) {
      if (draggedRec) setBodyKinematic(draggedRec, false);
      draggedRec = assetDrag.rec;
      dragPrev = null;
      setBodyKinematic(draggedRec, true);
    } else if (!assetDrag && draggedRec) {
      var rec = draggedRec;
      var b = bodyOf(rec);
      if (b && rec.phys.centerY !== undefined) {
        b.setTranslation({ x: rec.group.position.x, y: rec.group.position.y + rec.phys.centerY, z: rec.group.position.z }, true);
        if (dragPrev) {
          b.setLinvel({
            x: Math.max(-25, Math.min(25, (rec.group.position.x - dragPrev.x) / PHYS.dt)),
            y: 0,
            z: Math.max(-25, Math.min(25, (rec.group.position.z - dragPrev.z) / PHYS.dt))
          }, true);
        }
      }
      setBodyKinematic(rec, false);
      draggedRec = null;
      dragPrev = null;
    }
    if (draggedRec) {
      var p = draggedRec.group.position;
      var rb = bodyOf(draggedRec);
      if (rb) rb.setNextKinematicTranslation({ x: p.x, y: p.y + draggedRec.phys.centerY, z: p.z });
      dragPrev = { x: p.x, z: p.z };
    }
  }

  // ---------- 相机防穿地 ----------
  var baseApplyCamera = applyCamera;
  applyCamera = function () {
    baseApplyCamera();
    var minY = heightAt(camera.position.x, camera.position.z) + 1.8;
    if (camera.position.y < minY) {
      camera.position.y = minY;
      camera.lookAt(cur.look);
    }
    var lookMin = heightAt(cur.look.x, cur.look.z) + 1;
    if (cur.look.y < lookMin) cur.look.y = lookMin;
  };

  // ---------- 时间轴 UI ----------
  var SPEEDS = [0.25, 1, 2, 4];
  var playBtn = document.getElementById('tl-play');
  var stepBtn = document.getElementById('tl-step');
  var resetBtn = document.getElementById('tl-reset');
  var speedBtn = document.getElementById('tl-speed');
  var scrubEl = document.getElementById('tl-scrub');
  var readoutEl = document.getElementById('tl-readout');
  function syncTimelineUI() {
    playBtn.textContent = TL.playing ? '暂停' : '播放';
    playBtn.classList.toggle('on', TL.playing);
    speedBtn.textContent = TL.speed + '×';
    scrubEl.value = String(TL.tick);
    readoutEl.textContent = 't ' + (TL.tick * PHYS.dt).toFixed(2) + 's · #' + TL.tick;
  }
  playBtn.addEventListener('click', function () { TL.playing = !TL.playing; syncTimelineUI(); });
  stepBtn.addEventListener('click', function () { TL.playing = false; stepOnce(); renderPhysics(1); syncTimelineUI(); });
  resetBtn.addEventListener('click', function () { restoreInitial(); });
  speedBtn.addEventListener('click', function () {
    var i = SPEEDS.indexOf(TL.speed);
    TL.speed = SPEEDS[(i + 1) % SPEEDS.length];
    syncTimelineUI();
  });
  scrubEl.addEventListener('change', function () { TL.playing = false; seek(Number(scrubEl.value)); });
  document.getElementById('town-drop').addEventListener('click', function () { dispatch({ type: 'town.dropCrate' }); });
  document.getElementById('town-gust').addEventListener('click', function () { dispatch({ type: 'town.gust', x: -16, z: 0, power: 5.5 }); });
  document.getElementById('town-reset').addEventListener('click', function () { restoreInitial(); showEvent('小镇已重置到 t 0'); });
  var gridBtn = document.getElementById('layer-grid');
  gridBtn.addEventListener('click', function () {
    gGrid.visible = !gGrid.visible;
    gridBtn.classList.toggle('on', gGrid.visible);
  });
  syncTimelineUI();

  // ---------- 主循环：固定步长累加器 ----------
  var baseFrame = frame;
  var loopLast = 0;
  frame = function (t) {
    var dt = loopLast ? Math.max(0, Math.min(0.15, (t - loopLast) / 1000)) : 0;
    loopLast = t;
    monitorDrag();
    if (TL.playing) {
      TL.acc += dt * TL.speed;
      var steps = 0;
      while (TL.acc >= PHYS.dt && steps < 8) {
        stepOnce();
        TL.acc -= PHYS.dt;
        steps++;
      }
      if (steps) syncTimelineUI();
    }
    renderPhysics(TL.playing ? Math.min(1, TL.acc / PHYS.dt) : 1);
    baseFrame(t);
  };
  applyTimeline(0);
  showEvent('真实尺度 1u=1m · 太阳 PBR 光照与高度场物理已运行');

  // ---------- 3D 元素库与沙盘建模 ----------
  var ELEMENTS = [
    { id: 'el-hall', name: '市政厅', group: '建筑', w: 22, h: 26, d: 16, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '市政厅', x: x, z: z, w: 22, h: 11, d: 16, color: 0xc4b69f, roof: 0x8a462f, roofH: 5, tower: 10, porch: true });
    } },
    { id: 'el-post', name: '邮局', group: '建筑', w: 14, h: 12, d: 12, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '邮局', x: x, z: z, w: 14, h: 8, d: 12, color: 0xada390, roof: 0x49606e, roofH: 4 });
    } },
    { id: 'el-bakery', name: '面包房', group: '建筑', w: 11, h: 9, d: 9, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '面包房', x: x, z: z, w: 11, h: 6, d: 9, color: 0xc49e72, roof: 0x924c34, roofH: 3 });
    } },
    { id: 'el-inn', name: '旅店', group: '建筑', w: 18, h: 17, d: 14, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '旅店', x: x, z: z, w: 18, h: 12, d: 14, color: 0xbca88c, roof: 0x5a473a, roofH: 5, porch: true });
    } },
    { id: 'el-store', name: '杂货铺', group: '建筑', w: 15, h: 11, d: 12, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '杂货铺', x: x, z: z, w: 15, h: 7, d: 12, color: 0x9da7ab, roof: 0x5a6d78, roofH: 4 });
    } },
    { id: 'el-home', name: '住宅', group: '建筑', w: 9, h: 9, d: 8, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '住宅', x: x, z: z, w: 9, h: 6, d: 8, color: 0xc6b499, roof: 0x6a4b3d, roofH: 3 });
    } },
    { id: 'el-barn', name: '谷仓', group: '建筑', w: 14, h: 12, d: 12, build: function (x, z) {
      return building({ id: 'el-' + (++TOWN_SEQ), label: '谷仓', x: x, z: z, w: 14, h: 8, d: 12, color: 0x8f523c, roof: 0x5c372c, roofH: 4 });
    } },
    { id: 'el-tower', name: '水塔', group: '建筑', w: 8, h: 22, d: 8, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '水塔', x: x, z: z, w: 4, h: 22, d: 4, staticBody: true, shape: 'cylinder', build: function (g) {
        var leg = solid(new T.CylinderGeometry(1.8, 2.5, 14, 12), pbr(0x5f6a70, 0.7, 0.25)); leg.position.y = 7; g.add(leg);
        var tank = solid(new T.CylinderGeometry(4.2, 4.2, 7, 20), pbr(0x6f9eb2, 0.55, 0.2)); tank.position.y = 17.5; g.add(tank);
        var cap = solid(new T.ConeGeometry(4.6, 2.2, 20), pbr(0x8d9aa3, 0.65)); cap.position.y = 22.1; g.add(cap);
        return leg;
      } });
    } },
    { id: 'el-windmill', name: '风车', group: '建筑', w: 14, h: 19, d: 5, build: function (x, z) {
      var id = 'el-' + (++TOWN_SEQ);
      var rec = townAdd({ id: id, label: '风车', x: x, z: z, w: 3, h: 16, d: 3, staticBody: true, shape: 'cylinder', build: function (g) {
        var t = solid(new T.CylinderGeometry(1.6, 2.8, 16, 14), pbr(0xd8cbb6, 0.88)); t.position.y = 8; g.add(t);
        var cap = solid(new T.ConeGeometry(2.2, 2.4, 14), pbr(0x7d5340, 0.85)); cap.position.y = 17.2; g.add(cap);
        return t;
      } });
      var blades = new T.Group();
      blades.name = 'windmill-blades:' + id;
      blades.position.set(0, 14.5, 2.4);
      for (var i = 0; i < 4; i++) {
        var arm = new T.Group(); arm.rotation.z = i * Math.PI / 2;
        var spar = solid(new T.BoxGeometry(0.3, 9, 0.3), pbr(0x604632, 0.8)); spar.position.y = 4.5; arm.add(spar);
        var sail = solid(new T.BoxGeometry(2.1, 6.8, 0.1), pbr(0xd8cdb8, 0.9)); sail.position.set(1.1, 5.4, 0.06); arm.add(sail);
        blades.add(arm);
      }
      rec.group.add(blades);
      return rec;
    } },
    { id: 'el-tree-big', name: '大树', group: '自然', w: 6, h: 9, d: 6, build: function (x, z) { return tree(x, z, 1.15); } },
    { id: 'el-tree-small', name: '小树', group: '自然', w: 4, h: 6, d: 4, build: function (x, z) { return tree(x, z, 0.78); } },
    { id: 'el-rock', name: '岩石', group: '自然', w: 2.6, h: 1.8, d: 2.2, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '岩石', labelH: 0.7, x: x, z: z, w: 2.6, h: 1.8, d: 2.2, staticBody: true,
        build: function (g) { return solid(new T.DodecahedronGeometry(1.4, 0), pbr(0x7d807c, 0.96)); } });
    } },
    { id: 'el-bush', name: '灌木', group: '自然', w: 2.2, h: 1.4, d: 2.2, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '灌木', labelH: 0.6, x: x, z: z, w: 2.2, h: 1.4, d: 2.2, staticBody: true,
        build: function (g) {
          var b1 = solid(new T.IcosahedronGeometry(1.0, 1), pbr(0x55794f, 0.95)); b1.position.y = 0.9; g.add(b1);
          var b2 = solid(new T.IcosahedronGeometry(0.75, 1), pbr(0x61865a, 0.95)); b2.position.set(0.7, 0.65, 0.3); g.add(b2);
          return b1;
        } });
    } },
    { id: 'el-lamp', name: '路灯', group: '结构', w: 0.4, h: 5.2, d: 0.4, build: function (x, z) { return lamp(x, z); } },
    { id: 'el-bench', name: '长椅', group: '结构', w: 2.2, h: 0.9, d: 0.7, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '长椅', labelH: 0.6, x: x, z: z, w: 2.2, h: 0.9, d: 0.7, staticBody: true,
        build: function (g) {
          var seat = solid(new T.BoxGeometry(2.2, 0.16, 0.65), pbr(0x8b6545, 0.85)); seat.position.y = 0.5; g.add(seat);
          var back = solid(new T.BoxGeometry(2.2, 0.5, 0.12), pbr(0x8b6545, 0.85)); back.position.set(0, 0.8, -0.28); g.add(back);
          for (var s = -1; s <= 1; s += 2) {
            var leg = solid(new T.BoxGeometry(0.14, 0.5, 0.55), pbr(0x4c555c, 0.6, 0.3)); leg.position.set(s * 0.85, 0.25, 0); g.add(leg);
          }
          return seat;
        } });
    } },
    { id: 'el-fountain', name: '喷泉', group: '结构', w: 8, h: 4, d: 8, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '喷泉', x: x, z: z, w: 8, h: 4, d: 8, staticBody: true, shape: 'cylinder',
        build: function (g) {
          var basin = solid(new T.CylinderGeometry(4, 4.4, 1.4, 28), pbr(0xa8a091, 0.85)); basin.position.y = 0.7; g.add(basin);
          var water = solid(new T.CylinderGeometry(3.5, 3.5, 0.2, 28), pbr(0x5ba8c4, 0.25, 0.1), false); water.position.y = 1.42; g.add(water);
          var pillar = solid(new T.CylinderGeometry(0.55, 0.8, 2.2, 16), pbr(0xa8a091, 0.85)); pillar.position.y = 2.2; g.add(pillar);
          return basin;
        } });
    } },
    { id: 'el-fence', name: '围栏', group: '结构', w: 4, h: 1.3, d: 0.3, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '围栏', labelH: 0.6, x: x, z: z, w: 4, h: 1.3, d: 0.3, staticBody: true,
        build: function (g) {
          for (var i = -1; i <= 1; i++) {
            var post = solid(new T.BoxGeometry(0.18, 1.3, 0.18), pbr(0x8a6b4b, 0.88)); post.position.set(i * 1.8, 0.65, 0); g.add(post);
          }
          var rail = solid(new T.BoxGeometry(4, 0.14, 0.12), pbr(0x8a6b4b, 0.88)); rail.position.y = 0.95; g.add(rail);
          return rail;
        } });
    } },
    { id: 'el-crate', name: '木箱', group: '道具', dynamic: true, w: 1, h: 1, d: 1, build: function (x, z) { return crate(x, z); } },
    { id: 'el-barrel', name: '木桶', group: '道具', dynamic: true, w: 0.8, h: 1.2, d: 0.8, build: function (x, z) { return barrel(x, z); } },
    { id: 'el-cart', name: '手推车', group: '道具', dynamic: true, w: 2.2, h: 1.1, d: 1.3, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '手推车', labelH: 0.9, x: x, y: heightAt(x, z), z: z, w: 2.2, h: 1.1, d: 1.3, color: 0x9e6b45, density: 320 });
    } },
    { id: 'el-ball', name: '石球', group: '道具', dynamic: true, w: 1.2, h: 1.2, d: 1.2, build: function (x, z) {
      return townAdd({ id: 'el-' + (++TOWN_SEQ), label: '石球', labelH: 0.8, x: x, y: heightAt(x, z) + 1.2, z: z, w: 1.2, h: 1.2, d: 1.2, shape: 'sphere', color: 0x8e9490, density: 1200, restitution: 0.35 });
    } }
  ];
  var ELEMENT_BY_ID = {};
  ELEMENTS.forEach(function (e) { ELEMENT_BY_ID[e.id] = e; });

  function commitLayout() {
    if (!PHYS.world) return;
    TL.playing = false;
    TOWN.initialSnapshot = PHYS.world.takeSnapshot();
    TL.baseTick = TL.tick;
    TL.acc = 0;
    TL.log = [];
    applyTimeline(TL.tick);
    syncTimelineUI();
  }
  function spawnElement(type, x, z, opts) {
    var def = ELEMENT_BY_ID[type];
    if (!def) return null;
    var nx = Math.max(-HALF + 2, Math.min(HALF - 2, x));
    var nz = Math.max(-HALF + 2, Math.min(HALF - 2, z));
    var rec = def.build(nx, nz);
    rec.elementType = type;
    rec.userAdded = true;
    if (opts && opts.rotY) {
      rec.group.rotation.y = opts.rotY;
      var b = bodyOf(rec);
      if (b) b.setRotation(quatOfAxisY(opts.rotY), true);
    }
    TL.commandLog.push({ tick: TL.tick, type: 'element.place', element: type, x: nx, z: nz, rotY: (opts && opts.rotY) || 0 });
    commitLayout();
    selectAsset(rec);
    return rec;
  }
  function collectLayout() {
    var out = [];
    for (var i = 0; i < assets.length; i++) {
      var a = assets[i];
      if (!a.userAdded) continue;
      out.push({ type: a.elementType, x: Number(a.group.position.x.toFixed(2)), z: Number(a.group.position.z.toFixed(2)), rotY: Number(a.group.rotation.y.toFixed(4)) });
    }
    return out;
  }
  function removeUserElements(includeBuiltin) {
    for (var i = assets.length - 1; i >= 0; i--) {
      if (includeBuiltin || assets[i].userAdded) removeAsset(assets[i].id);
    }
    commitLayout();
  }
  function loadLayout(list) {
    removeUserElements(true);
    for (var i = 0; i < list.length; i++) {
      spawnElement(list[i].type, list[i].x, list[i].z, { rotY: list[i].rotY });
    }
    return list.length;
  }
  function rotateSelected() {
    if (!selectedAsset) return false;
    var r = (selectedAsset.group.rotation.y || 0) + Math.PI / 2;
    selectedAsset.group.rotation.y = r;
    var b = bodyOf(selectedAsset);
    if (b) b.setRotation(quatOfAxisY(r), true);
    TL.commandLog.push({ tick: TL.tick, type: 'element.rotate', id: selectedAsset.id, rotY: r });
    commitLayout();
    return true;
  }

  // 幽灵预览 + 点地落位（capture 阶段拦截，避开底座相机拖拽）
  var placing = null;
  var ghost = new T.Group();
  ghost.name = 'element-ghost';
  var ghostBox = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: 0.14, depthWrite: false }));
  var ghostEdges = new T.LineSegments(new T.EdgesGeometry(new T.BoxGeometry(1, 1, 1)), new T.LineBasicMaterial({ color: COL.cyan, transparent: true, opacity: 0.85 }));
  var ghostRing = new T.Mesh(new T.RingGeometry(0.85, 1.05, 40).rotateX(-Math.PI / 2), new T.MeshBasicMaterial({ color: COL.cyan, side: T.DoubleSide, transparent: true, opacity: 0.9 }));
  ghost.add(ghostBox); ghost.add(ghostEdges); ghost.add(ghostRing);
  ghost.visible = false;
  scene.add(ghost);
  var ghostPoint = new T.Vector3();
  function setPlacing(type) {
    placing = type;
    var def = type ? ELEMENT_BY_ID[type] : null;
    ghost.visible = !!def;
    if (def) {
      ghostBox.scale.set(def.w, def.h, def.d);
      ghostEdges.scale.set(def.w, def.h, def.d);
      ghostBox.position.y = def.h / 2;
      ghostEdges.position.y = def.h / 2;
      ghostRing.scale.set(Math.max(1, Math.max(def.w, def.d) * 0.65), 1, Math.max(1, Math.max(def.w, def.d) * 0.65));
      showEvent('放置模式：' + def.name + ' · 点击地面落位，Esc 取消');
    } else {
      showEvent('已退出放置模式');
    }
    document.querySelectorAll('.el-item').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-element') === placing);
    });
  }
  function updateGhost(e) {
    if (!placing) return;
    setPointerNDC(e);
    raycaster.setFromCamera(ndc, camera);
    dragPlane.constant = 0;
    if (!raycaster.ray.intersectPlane(dragPlane, ghostPoint)) return;
    var nx = e.shiftKey ? ghostPoint.x : Math.round(ghostPoint.x / CELL) * CELL;
    var nz = e.shiftKey ? ghostPoint.z : Math.round(ghostPoint.z / CELL) * CELL;
    nx = Math.max(-HALF + 2, Math.min(HALF - 2, nx));
    nz = Math.max(-HALF + 2, Math.min(HALF - 2, nz));
    ghost.position.set(nx, heightAt(nx, nz) + 0.12, nz);
  }
  canvas.addEventListener('pointermove', function (e) { updateGhost(e); });
  canvas.addEventListener('pointerdown', function (e) {
    if (!placing || e.button !== 0) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    updateGhost(e);
    spawnElement(placing, ghost.position.x, ghost.position.z);
    if (!e.shiftKey) setPlacing(null);
  }, true);
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && placing) {
      e.stopPropagation();
      e.preventDefault();
      setPlacing(null);
    } else if ((e.key === 'r' || e.key === 'R') && selectedAsset && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      rotateSelected();
    }
  }, true);

  var elStatus = document.getElementById('el-status');
  var groupsEl = document.getElementById('el-groups');
  var GROUP_ORDER = ['建筑', '自然', '结构', '道具'];
  GROUP_ORDER.forEach(function (gname) {
    var title = document.createElement('div');
    title.className = 'el-group-title';
    title.textContent = gname;
    groupsEl.appendChild(title);
    var grid = document.createElement('div');
    grid.className = 'el-grid';
    ELEMENTS.forEach(function (def) {
      if (def.group !== gname) return;
      var b = document.createElement('button');
      b.className = 'el-item';
      b.setAttribute('data-element', def.id);
      b.textContent = def.name;
      var sub = document.createElement('span');
      sub.textContent = def.w + '×' + def.h + 'm · ' + (def.dynamic ? '刚体' : '静态');
      b.appendChild(sub);
      b.addEventListener('click', function () {
        setPlacing(placing === def.id ? null : def.id);
      });
      grid.appendChild(b);
    });
    groupsEl.appendChild(grid);
  });
  var LAYOUT_KEY = 'moe_world_sandbox_layout';
  document.getElementById('el-save').addEventListener('click', function () {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(collectLayout()));
      elStatus.textContent = '已保存 ' + collectLayout().length + ' 个自建元素';
    } catch (err) { elStatus.textContent = '本地存储不可用'; }
  });
  document.getElementById('el-load').addEventListener('click', function () {
    try {
      var raw = localStorage.getItem(LAYOUT_KEY);
      var list = raw ? JSON.parse(raw) : [];
      elStatus.textContent = '已恢复 ' + loadLayout(Array.isArray(list) ? list : []) + ' 个元素';
    } catch (err) { elStatus.textContent = '没有可恢复的布局'; }
  });
  document.getElementById('el-blank').addEventListener('click', function () {
    removeUserElements(true);
    setPlacing(null);
    elStatus.textContent = '空白沙盘 · 地形与时间轴保留';
  });

  // ---------- 对外接口 ----------
  var baseWorldBase = window.__worldBase;
  window.__worldBase = function () {
    var api = baseWorldBase();
    api.physics = {
      ready: PHYS.ready,
      stepOnce: stepOnce,
      snapshot: function () { return PHYS.world ? PHYS.world.takeSnapshot() : null; },
      bodyCount: function () { return PHYS.world ? PHYS.world.bodies.len() : 0; },
      gravity: function () { return PHYS.world ? vec3(PHYS.world.gravity) : null; }
    };
    api.timeline = {
      tick: function () { return TL.tick; },
      duration: TL.duration,
      playing: function () { return TL.playing; },
      setPlaying: function (v) { TL.playing = !!v; syncTimelineUI(); },
      setSpeed: function (v) { TL.speed = Number(v) || 1; syncTimelineUI(); },
      seek: seek,
      stepOnce: function () { stepOnce(); renderPhysics(1); syncTimelineUI(); },
      reset: restoreInitial,
      tracks: { property: PROPERTY_TRACKS, event: EVENT_TRACK.map(function (e) { return { t: e.t, text: e.text }; }) },
      log: function () { return TL.log.slice(); }
    };
    api.dispatch = dispatch;
    api.town = {
      dropCrate: dropCrate, gust: impulseNear, reset: restoreInitial,
      initialSnapshotBytes: TOWN.initialSnapshot ? TOWN.initialSnapshot.length : 0
    };
    api.terrain = { heightAt: heightAt };
    api.lighting = { sunPosition: function () { return vec3(sun.position); }, sunIntensity: function () { return sun.intensity; } };
    api.elements = {
      list: function () { return ELEMENTS.map(function (e) { return { id: e.id, name: e.name, group: e.group, dynamic: !!e.dynamic, w: e.w, h: e.h, d: e.d }; }); },
      place: spawnElement,
      removeUser: function () { removeUserElements(false); },
      clear: function () { removeUserElements(true); },
      rotateSelected: rotateSelected,
      layout: collectLayout,
      save: function () { localStorage.setItem(LAYOUT_KEY, JSON.stringify(collectLayout())); return collectLayout().length; },
      load: loadLayout,
      setPlacing: setPlacing
    };
    return api;
  };
