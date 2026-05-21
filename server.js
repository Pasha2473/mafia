const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const rooms = {};

function shuffle(array) {
  return array.sort(() => Math.random() - 0.5);
}

function getRolesConfig(count) {
  let mafias = 1;
  if (count >= 7 && count <= 8) mafias = 2;
  if (count >= 9) mafias = 3;

  const roles = [];
  for (let i = 0; i < mafias; i++) roles.push('Мафия');
  
  if (count >= 4) roles.push('Комиссар');
  if (count >= 5) roles.push('Доктор');
  if (count >= 6) roles.push('Любовница');

  while (roles.length < count) {
    roles.push('Мирный');
  }
  return shuffle(roles);
}

function setNextNightActiveRole(roomId) {
  const room = rooms[roomId];
  const order = ['Мафия', 'Любовница', 'Доктор', 'Комиссар'];
  
  const nextRole = order.find(role => {
    const hasAlivePlayer = room.players.some(p => p.role === role && p.alive);
    const alreadyMoved = room.nightMovedRoles.includes(role);
    return hasAlivePlayer && !alreadyMoved;
  });

  if (nextRole) {
    room.nightTurn = nextRole;
    broadcastGameState(roomId);
  } else {
    processNightResults(roomId);
  }
}

function processNightResults(roomId) {
  const room = rooms[roomId];
  room.phase = 'voting'; 
  room.nightTurn = null;

  let report = "";
  const blockedId = room.votes.mistress;
  
  if (blockedId) {
    const blockedPlayer = room.players.find(p => p.id === blockedId);
    if (blockedPlayer) {
      if (blockedPlayer.role === 'Мафия') room.votes.mafiaTarget = null;
      if (blockedPlayer.role === 'Доктор') room.votes.doctor = null;
      if (blockedPlayer.role === 'Комиссар') room.votes.sheriff = null;
      room.blockedPlayerId = blockedId;
    }
  } else {
    room.blockedPlayerId = null;
  }

  const finalKill = room.votes.mafiaTarget;
  if (finalKill && finalKill === room.votes.doctor) {
    report += "Ночью было совершено покушение, но Доктор спас жителя!";
  } else if (finalKill) {
    const victim = room.players.find(p => p.id === finalKill);
    if (victim) {
      victim.alive = false;
      report += `Убит игрок ${victim.username}.`;
    }
  } else {
    report += "Ночь прошла спокойно. Все живы!";
  }

  room.dayReport = report;
  
  room.votes.mafiaVotes = {}; 
  room.votes.mafiaTarget = null;
  room.votes.doctor = null;
  room.votes.mistress = null;
  room.votes.day = {}; 
  room.votedPlayers = []; 
  room.nightMovedRoles = [];

  checkGameEnd(roomId);
  broadcastGameState(roomId);
}

function shouldEndVotingEarly(room) {
  const aliveCount = room.players.filter(p => p.alive && !p.isAdmin).length;
  const remainingVotes = aliveCount - room.votedPlayers.length;
  if (remainingVotes === 0) return true;

  const standings = Object.entries(room.votes.day).map(([id, arr]) => ({ id, count: arr.length }));
  standings.sort((a, b) => b.count - a.count);

  const topVotes = standings.length > 0 ? standings[0].count : 0;
  const runnerUpVotes = standings.length > 1 ? standings[1].count : 0;

  if (topVotes > runnerUpVotes + remainingVotes) {
    return true;
  }
  return false;
}

function processDayVoting(roomId, adminOverrideTargetId = null) {
  const room = rooms[roomId];
  
  if (adminOverrideTargetId) {
    const expelled = room.players.find(p => p.id === adminOverrideTargetId);
    if (expelled) {
      expelled.alive = false;
      room.dayReport = `Ведущий принудительно выгнал игрока ${expelled.username}.`;
    }
  } else {
    let maxVotes = 0;
    let expelledId = null;
    let tie = false;

    for (const [targetId, votersArray] of Object.entries(room.votes.day)) {
      if (votersArray.length > maxVotes) {
        maxVotes = votersArray.length;
        expelledId = targetId;
        tie = false;
      } else if (votersArray.length === maxVotes) {
        tie = true;
      }
    }

    if (expelledId && !tie) {
      const expelled = room.players.find(p => p.id === expelledId);
      if (expelled) {
        expelled.alive = false;
        room.dayReport = `Горожане выгнали игрока ${expelled.username}.`;
      }
    } else {
      room.dayReport = "Голоса разделились равным счетом. Никто не покинул город.";
    }
  }

  room.phase = 'night';
  room.votes.day = {};
  room.votedPlayers = [];
  room.blockedPlayerId = null; 
  
  checkGameEnd(roomId); 
  if (room.phase !== 'ended') {
    setNextNightActiveRole(roomId);
  } else {
    broadcastGameState(roomId);
  }
}

function checkGameEnd(roomId) {
  const room = rooms[roomId];
  if (room.isForceEnded) return;

  const mafias = room.players.filter(p => p.alive && p.role === 'Мафия').length;
  const civilians = room.players.filter(p => p.alive && p.role !== 'Мафия').length;

  if (mafias === 0) {
    room.phase = 'ended';
    const winners = room.players.filter(p => p.alive && p.role !== 'Мафия').map(p => p.username);
    room.winner = `Мирные жители (${winners.join(', ')})`;
  } else if (mafias >= civilians) {
    room.phase = 'ended';
    const winners = room.players.filter(p => p.alive && p.role === 'Мафия').map(p => p.username);
    room.winner = `Мафия (${winners.join(', ')})`;
  }
}

function broadcastGameState(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  const formattedMafiaVotes = {};
  if (room.votes.mafiaVotes) {
    for (const [voterId, targetId] of Object.entries(room.votes.mafiaVotes)) {
      const voter = room.players.find(p => p.id === voterId);
      if (voter) {
        if (!formattedMafiaVotes[targetId]) formattedMafiaVotes[targetId] = [];
        formattedMafiaVotes[targetId].push(voter.username);
      }
    }
  }

  room.players.forEach(player => {
    const clientPlayers = room.players.map(p => ({
      id: p.id,
      username: p.username,
      alive: p.alive,
      isAdmin: p.isAdmin,
      role: (room.phase === 'ended' || player.isAdmin || p.id === player.id || (player.role === 'Мафия' && p.role === 'Мафия')) ? (p.role || '') : '',
      mafiaVotersList: (player.role === 'Мафия' || player.isAdmin) ? (formattedMafiaVotes[p.id] || []) : []
    }));

    io.to(player.id).emit('gameState', {
      phase: room.phase,
      nightTurn: room.nightTurn, 
      dayReport: room.dayReport,
      winner: room.winner,
      players: clientPlayers,
      myRole: player.role,
      isAlive: player.alive,
      blockedPlayerId: room.blockedPlayerId, 
      dayVotes: room.votes.day, 
      votedPlayers: room.votedPlayers,
      isForceEnded: room.isForceEnded
    });
  });
}

function removePlayerFromRooms(socketId) {
  for (const roomId in rooms) {
    const room = rooms[roomId];
    const idx = room.players.findIndex(p => p.id === socketId);
    if (idx !== -1) {
      room.players.splice(idx, 1);
      if (room.players.length === 0) {
        delete rooms[roomId];
      } else {
        if (room.phase !== 'lobby' && room.phase !== 'ended') {
          checkGameEnd(roomId);
        }
        broadcastGameState(roomId);
      }
    }
  }
}

io.on('connection', (socket) => {
  socket.on('joinRoom', ({ roomId, username, isAdmin }) => {
    const cleanName = username.trim();
    if (!rooms[roomId]) {
      rooms[roomId] = { 
        phase: 'lobby', players: [], nightTurn: null, nightMovedRoles: [], dayReport: '',
        votes: { mafiaVotes: {}, mafiaTarget: null, doctor: null, sheriff: null, mistress: null, day: {} }, votedPlayers: [], blockedPlayerId: null, winner: null, isForceEnded: false
      };
    }
    const room = rooms[roomId];

    const isNameTaken = room.players.some(p => p.username.toLowerCase() === cleanName.toLowerCase());
    if (isNameTaken) {
      socket.emit('joinError', 'Этот ник уже занят в комнате!');
      return;
    }

    if (!room.players.find(p => p.id === socket.id)) {
      room.players.push({ id: socket.id, username: cleanName, role: null, alive: true, isAdmin: isAdmin });
    }
    broadcastGameState(roomId);
  });

  socket.on('leaveRoom', () => {
    removePlayerFromRooms(socket.id);
  });

  socket.on('startGame', (roomId) => {
    const room = rooms[roomId];
    if (!room) return;

    const caller = room.players.find(p => p.id === socket.id);
    if (!caller || !caller.isAdmin) return;

    const realPlayers = room.players.filter(p => !p.isAdmin);
    if (realPlayers.length < 4) return;

    const shuffledRoles = getRolesConfig(realPlayers.length);
    let roleIdx = 0;
    room.players.forEach(p => {
      if (p.isAdmin) {
        p.role = null;
        p.alive = true;
      } else {
        p.role = shuffledRoles[roleIdx++];
        p.alive = true;
      }
    });
    
    room.phase = 'night';
    room.isForceEnded = false;
    room.winner = null;
    room.dayReport = '';
    room.nightMovedRoles = [];
    setNextNightActiveRole(roomId);
  });

  socket.on('nightAction', ({ roomId, targetId, role }) => {
    const room = rooms[roomId];
    if (!room || room.phase !== 'night' || room.nightTurn !== role) return;

    if (role === 'Мафия') {
      const aliveMafias = room.players.filter(p => p.alive && p.role === 'Мафия');
      
      room.votes.mafiaVotes[socket.id] = targetId;
      const subVotes = Object.values(room.votes.mafiaVotes);
      
      if (subVotes.length < aliveMafias.length) {
        broadcastGameState(roomId);
        return;
      }

      const voteCounts = {};
      subVotes.forEach(tid => voteCounts[tid] = (voteCounts[tid] || 0) + 1);
      
      let leadingTargetId = null;
      let leadingCount = 0;
      for (const [tid, count] of Object.entries(voteCounts)) {
        if (count > leadingCount) { leadingTargetId = tid; leadingCount = count; }
      }

      const majorityNeeded = Math.ceil(aliveMafias.length / 2);
      
      if (leadingCount >= majorityNeeded) {
        room.votes.mafiaTarget = leadingTargetId;
        room.nightMovedRoles.push('Мафия');
        setNextNightActiveRole(roomId);
      } else {
        room.votes.mafiaVotes = {};
        aliveMafias.forEach(m => io.to(m.id).emit('mafiaResetAlert', 'Ваши мнения разошлись! Голосуйте заново.'));
        broadcastGameState(roomId);
      }
      return;
    }

    if (role === 'Доктор') room.votes.doctor = targetId;
    if (role === 'Любовница') room.votes.mistress = targetId;
    if (role === 'Комиссар') {
      const target = room.players.find(p => p.id === targetId);
      const checkResult = target ? `${target.username} — ${target.role === 'Мафия' ? '🛑 МАФИЯ!' : '🟢 Мирный житель.'}` : 'Не найден';
      socket.emit('sheriffResult', checkResult);
    }

    setTimeout(() => {
      room.nightMovedRoles.push(role);
      setNextNightActiveRole(roomId);
    }, 100);
  });

  socket.on('dayVote', ({ roomId, targetId, voterName }) => {
    const room = rooms[roomId];
    if (!room || room.phase !== 'voting') return;

    if (!room.votes.day[targetId]) room.votes.day[targetId] = [];
    room.votes.day[targetId].push(voterName);
    room.votedPlayers.push(socket.id);

    if (shouldEndVotingEarly(room)) {
      processDayVoting(roomId);
    } else {
      broadcastGameState(roomId);
    }
  });

  // НОВОЕ: Обработчик принудительного кика на голосовании Ведущим
  socket.on('adminOverrideVote', ({ roomId, targetId }) => {
    const room = rooms[roomId];
    if (!room || room.phase !== 'voting') return;
    const caller = room.players.find(p => p.id === socket.id);
    if (!caller || !caller.isAdmin) return;

    processDayVoting(roomId, targetId);
  });

  socket.on('adminForceEnd', (roomId) => {
    const room = rooms[roomId];
    if (!room) return;
    const caller = room.players.find(p => p.id === socket.id);
    if (!caller || !caller.isAdmin) return;

    room.phase = 'ended';
    room.isForceEnded = true;
    room.winner = null;
    broadcastGameState(roomId);
  });

  socket.on('adminKickPlayer', ({ roomId, targetId }) => {
    const room = rooms[roomId];
    if (!room || room.phase !== 'lobby') return;
    const caller = room.players.find(p => p.id === socket.id);
    if (!caller || !caller.isAdmin) return;

    const targetIdx = room.players.findIndex(p => p.id === targetId);
    if (targetIdx !== -1 && !room.players[targetIdx].isAdmin) {
      io.to(targetId).emit('kickToLogin');
      room.players.splice(targetIdx, 1);
      broadcastGameState(roomId);
    }
  });

  socket.on('adminRenamePlayer', ({ roomId, targetId, newName }) => {
    const room = rooms[roomId];
    if (!room) return;
    const caller = room.players.find(p => p.id === socket.id);
    if (!caller || !caller.isAdmin) return;

    const target = room.players.find(p => p.id === targetId);
    if (target && !target.isAdmin) {
      target.username = newName.trim();
      broadcastGameState(roomId);
    }
  });

  socket.on('adminClearLobby', (roomId) => {
    const room = rooms[roomId];
    if (!room) return;
    const caller = room.players.find(p => p.id === socket.id);
    if (!caller || !caller.isAdmin) return;

    room.players.forEach(p => {
      if (!p.isAdmin) {
        io.to(p.id).emit('kickToLogin');
      }
    });
    
    room.players = room.players.filter(p => p.isAdmin);
    room.phase = 'lobby';
    room.nightTurn = null;
    room.nightMovedRoles = [];
    room.dayReport = '';
    room.votes = { mafiaVotes: {}, mafiaTarget: null, doctor: null, sheriff: null, mistress: null, day: {} };
    room.votedPlayers = [];
    room.blockedPlayerId = null;
    room.winner = null;
    room.isForceEnded = false;

    broadcastGameState(roomId);
  });

  socket.on('disconnect', () => {
    removePlayerFromRooms(socket.id);
  });
});

const PORT = process.env.PORT || 8888;
server.listen(PORT, '0.0.0.0');
