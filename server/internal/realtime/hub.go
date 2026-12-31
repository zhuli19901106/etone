package realtime

import (
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type Event struct {
	Type string `json:"type"`
	Data any    `json:"data"`
}

type Conn struct {
	hub       *Hub
	orgID     string
	userID    string
	ws        *websocket.Conn
	send      chan []byte
	closeOnce sync.Once
}

type Hub struct {
	mu        sync.RWMutex
	orgs      map[string]map[string]map[*Conn]struct{}
	onMessage func(orgID, userID string, raw []byte)

	// statusSubs maps a status owner's user ID to connections that want live
	// updates for that user's personal status. Every connection is implicitly
	// subscribed to its own user ID so the account menu stays in sync.
	statusSubs        map[string]map[*Conn]struct{}
	connStatusTargets map[*Conn]map[string]struct{}
}

func NewHub() *Hub {
	return &Hub{
		orgs:              make(map[string]map[string]map[*Conn]struct{}),
		statusSubs:        make(map[string]map[*Conn]struct{}),
		connStatusTargets: make(map[*Conn]map[string]struct{}),
	}
}

func (h *Hub) SetOnMessage(fn func(orgID, userID string, raw []byte)) {
	h.onMessage = fn
}

func (h *Hub) add(c *Conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	users, ok := h.orgs[c.orgID]
	if !ok {
		users = make(map[string]map[*Conn]struct{})
		h.orgs[c.orgID] = users
	}
	conns, ok := users[c.userID]
	first := false
	if !ok {
		conns = make(map[*Conn]struct{})
		users[c.userID] = conns
		first = true
	}
	conns[c] = struct{}{}
	targets := map[string]struct{}{c.userID: {}}
	h.connStatusTargets[c] = targets
	if h.statusSubs[c.userID] == nil {
		h.statusSubs[c.userID] = make(map[*Conn]struct{})
	}
	h.statusSubs[c.userID][c] = struct{}{}
	return first
}

func (h *Hub) remove(c *Conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for target := range h.connStatusTargets[c] {
		if set := h.statusSubs[target]; set != nil {
			delete(set, c)
			if len(set) == 0 {
				delete(h.statusSubs, target)
			}
		}
	}
	delete(h.connStatusTargets, c)
	users, ok := h.orgs[c.orgID]
	if !ok {
		return false
	}
	conns, ok := users[c.userID]
	if !ok {
		return false
	}
	if _, ok := conns[c]; !ok {
		return false
	}
	delete(conns, c)
	c.closeOnce.Do(func() { close(c.send) })
	last := false
	if len(conns) == 0 {
		delete(users, c.userID)
		last = true
	}
	if len(users) == 0 {
		delete(h.orgs, c.orgID)
	}
	return last
}

func (h *Hub) enqueue(c *Conn, b []byte) {
	defer func() { _ = recover() }()
	select {
	case c.send <- b:
	default:
		// Slow client: drop this event rather than blocking the sender.
	}
}

func (h *Hub) Broadcast(orgID string, userIDs []string, ev Event) {
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	users, ok := h.orgs[orgID]
	if !ok {
		return
	}
	for _, uid := range userIDs {
		for c := range users[uid] {
			h.enqueue(c, b)
		}
	}
}

func (h *Hub) SendToUser(orgID, userID string, ev Event) {
	h.Broadcast(orgID, []string{userID}, ev)
}

// SetStatusSubscriptions replaces the status watch list for all connections
// of userID in orgID. Connections are always kept subscribed to their own ID.
func (h *Hub) SetStatusSubscriptions(orgID, userID string, targetIDs []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	users := h.orgs[orgID]
	if users == nil {
		return
	}
	conns := users[userID]
	for c := range conns {
		for target := range h.connStatusTargets[c] {
			if set := h.statusSubs[target]; set != nil {
				delete(set, c)
				if len(set) == 0 {
					delete(h.statusSubs, target)
				}
			}
		}
		next := map[string]struct{}{c.userID: {}}
		for _, id := range targetIDs {
			if id != "" {
				next[id] = struct{}{}
			}
		}
		h.connStatusTargets[c] = next
		for target := range next {
			if h.statusSubs[target] == nil {
				h.statusSubs[target] = make(map[*Conn]struct{})
			}
			h.statusSubs[target][c] = struct{}{}
		}
	}
}

// BroadcastStatus sends a status event only to connections subscribed to
// targetUserID (including the user's own connections).
func (h *Hub) BroadcastStatus(targetUserID string, ev Event) {
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.statusSubs[targetUserID] {
		h.enqueue(c, b)
	}
}

func (h *Hub) BroadcastOrg(orgID string, ev Event) {
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	users, ok := h.orgs[orgID]
	if !ok {
		return
	}
	for _, conns := range users {
		for c := range conns {
			h.enqueue(c, b)
		}
	}
}

func (h *Hub) KickUser(orgID, userID string) {
	h.mu.Lock()
	users, ok := h.orgs[orgID]
	if !ok {
		h.mu.Unlock()
		return
	}
	conns, ok := users[userID]
	if !ok || len(conns) == 0 {
		h.mu.Unlock()
		return
	}
	for c := range conns {
		c.closeOnce.Do(func() { close(c.send) })
		delete(conns, c)
	}
	delete(users, userID)
	if len(users) == 0 {
		delete(h.orgs, orgID)
	}
	h.mu.Unlock()
	h.BroadcastOrg(orgID, Event{Type: "presence", Data: map[string]any{"user_id": userID, "online": false}})
}

func (h *Hub) Online(orgID string) []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	res := make([]string, 0)
	if users, ok := h.orgs[orgID]; ok {
		for uid := range users {
			res = append(res, uid)
		}
	}
	return res
}

func (h *Hub) ServeWS(orgID, userID string, ws *websocket.Conn) {
	c := &Conn{hub: h, orgID: orgID, userID: userID, ws: ws, send: make(chan []byte, 256)}
	first := h.add(c)
	if first {
		h.BroadcastOrg(orgID, Event{Type: "presence", Data: map[string]any{"user_id": userID, "online": true}})
	}
	go c.writePump()
	c.readPump()
	last := h.remove(c)
	if last {
		h.BroadcastOrg(orgID, Event{Type: "presence", Data: map[string]any{"user_id": userID, "online": false}})
	}
}

func (c *Conn) readPump() {
	c.ws.SetReadLimit(64 * 1024)
	_ = c.ws.SetReadDeadline(time.Now().Add(70 * time.Second))
	c.ws.SetPongHandler(func(string) error {
		return c.ws.SetReadDeadline(time.Now().Add(70 * time.Second))
	})
	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			return
		}
		_ = c.ws.SetReadDeadline(time.Now().Add(70 * time.Second))
		if c.hub.onMessage != nil {
			go c.hub.onMessage(c.orgID, c.userID, data)
		}
	}
}

func (c *Conn) writePump() {
	ticker := time.NewTicker(30 * time.Second)
	defer func() {
		ticker.Stop()
		c.ws.Close()
	}()
	for {
		select {
		case msg, ok := <-c.send:
			if !ok {
				return
			}
			_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.ws.WriteMessage(websocket.TextMessage, msg); err != nil {
				log.Printf("ws write: %v", err)
				return
			}
		case <-ticker.C:
			_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.ws.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}
